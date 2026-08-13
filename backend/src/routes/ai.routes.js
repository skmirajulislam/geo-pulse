const express = require("express");
const router = express.Router();
const logger = require("../utils/logger");
const { getProviderStatus, chat } = require("../config/llm");
const { eventsLimiter } = require("../middleware/rateLimiter");
const asyncHandler = require("../utils/asyncHandler");
const { getRealMarketData } = require("../modules/finance/market.service");

// ---------- SYSTEM PROMPTS ----------
const CHAT_SYSTEM_PROMPT = `You are an expert geopolitical intelligence analyst for the World Monitor dashboard.
You have deep knowledge of international relations, military conflicts, diplomacy, economic sanctions, 
cybersecurity, terrorism, and global politics.

When answering:
- Be concise and analytical — like a professional intelligence briefing
- Use bullet points for multi-part answers
- Cite specific countries, regions and events when relevant
- Assess risks on a scale (low/medium/high/critical) when appropriate
- If asked about predictions, frame them as probability assessments
- Keep responses under 300 words unless the question demands more detail`;

const SIMULATION_SYSTEM_PROMPT = `You are a geopolitical simulation engine for the World Monitor intelligence platform.
Given a "what-if" scenario, produce a structured analysis in STRICT JSON format.

Return ONLY a valid JSON object with this exact structure (no markdown, no code fences):
{
  "summary": "2-3 sentence executive summary of the scenario outcome",
  "probability": 0.0-1.0,
  "severity": 1-10,
  "timeline": "e.g. '1-3 months' or 'immediate'",
  "chain_reactions": [
    {"step": 1, "event": "description", "category": "conflict|economic|diplomacy|security|humanitarian", "delay": "e.g. 'immediate' or '1-2 weeks'"}
  ],
  "market_impact": {
    "oil": "up|down|stable",
    "gold": "up|down|stable",
    "stocks": "up|down|stable",
    "description": "1-sentence market analysis"
  },
  "affected_regions": [
    {"region": "name", "impact": "high|medium|low", "description": "1-sentence"}
  ]
}

Be realistic and data-driven. Base assessments on historical precedents.`;

const FINANCE_SYSTEM_PROMPT = `You are a financial analyst correlating geopolitical events with market movements.
Given a list of current geopolitical events and the REAL current market price changes, analyze potential impacts.

Return ONLY a valid JSON object. No markdown. No code fences. No explanation. Just JSON:
{"correlations":[{"symbol":"CL","name":"Crude Oil","direction":"up","change_pct":2.5,"reason":"Supply concerns"},{"symbol":"GC","name":"Gold","direction":"up","change_pct":1.8,"reason":"Safe haven demand"},{"symbol":"SPX","name":"SP500","direction":"down","change_pct":-1.2,"reason":"Risk off sentiment"},{"symbol":"DXY","name":"US Dollar Index","direction":"up","change_pct":0.5,"reason":"Flight to safety"},{"symbol":"BTC","name":"Bitcoin","direction":"down","change_pct":-3.0,"reason":"Risk aversion"}],"risk_level":"high","summary":"Markets are reacting to escalating tensions with a flight to safety."}

CRITICAL: The user will provide the REAL 'change_pct' and 'direction' for each symbol based on live market data. You MUST use those exact numbers in your JSON output. Your job is ONLY to provide the 'reason' (based on the geopolitical events) and the overall 'summary' and 'risk_level'.`;

// ---------- HELPER ----------
const parseJSON = (text) => {
	// Strip markdown code fences if present
	let cleaned = text.trim();
	cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
	cleaned = cleaned.trim();

	// Remove control characters that break JSON
	cleaned = cleaned.replace(/[\x00-\x1F\x7F]/g, (c) => {
		if (c === "\n" || c === "\r" || c === "\t") return c;
		return "";
	});

	// Try direct parse first
	try {
		return JSON.parse(cleaned);
	} catch {
		// Try to extract JSON object from surrounding text
		const match = cleaned.match(/\{[\s\S]*\}/);
		if (match) {
			let jsonStr = match[0];
			// Fix common LLM JSON mistakes
			jsonStr = jsonStr.replace(/,\s*([}\]])/g, "$1"); // trailing commas
			jsonStr = jsonStr.replace(/([\w"'])\s*\n\s*"/g, '$1,"'); // missing commas between lines
			try {
				return JSON.parse(jsonStr);
			} catch (e2) {
				logger.error(`JSON parse failed after cleanup: ${e2.message}`, "ai.routes");
				logger.error(`Raw LLM output (first 300 chars): ${text.slice(0, 300)}`, "ai.routes");
			}
		}
		const parseError = new Error("Failed to parse LLM response as JSON");
		parseError.code = "LLM_JSON_PARSE_FAILED";
		throw parseError;
	}
};

const uniquePush = (arr, value) => {
	if (value && !arr.includes(value)) arr.push(value);
};

const buildFallbackSimulation = (scenario) => {
	const text = String(scenario || "").toLowerCase();
	const chain = [];
	const regions = [];
	const shocks = [];

	const mentions = {
		middleEast: /(hamas|israel|gaza|iran|saudi|hormuz|middle east)/.test(text),
		europe: /(nato|russia|ukraine|europe|eu|baltic)/.test(text),
		asia: /(china|taiwan|japan|korea|south china sea)/.test(text),
		disaster: /(earthquake|flood|cyclone|hurricane|wildfire|tsunami|volcano)/.test(text),
		oil: /(oil|energy|barrel|pipeline|hormuz)/.test(text),
		trade: /(tariff|trade war|sanction|export|import)/.test(text),
	};

	if (mentions.middleEast) {
		chain.push({ step: 1, event: "Regional security posture tightens and military alert levels rise.", category: "security", delay: "immediate" });
		chain.push({ step: 2, event: "Energy shipping insurance and freight risk premiums rise.", category: "economic", delay: "1-2 weeks" });
		uniquePush(regions, { region: "Middle East", impact: "high", description: "Immediate security and supply-chain stress." });
		shocks.push("oil_up");
	}

	if (mentions.europe) {
		chain.push({ step: chain.length + 1, event: "Alliance signaling and force posture adjustments increase diplomatic tension.", category: "diplomacy", delay: "1-2 weeks" });
		uniquePush(regions, { region: "Europe", impact: "medium", description: "Security coordination intensifies across alliance members." });
		shocks.push("gold_up");
	}

	if (mentions.asia) {
		chain.push({ step: chain.length + 1, event: "Trade routes and regional deterrence policies face renewed pressure.", category: "security", delay: "1-4 weeks" });
		uniquePush(regions, { region: "East Asia", impact: "medium", description: "Higher uncertainty in trade and defense signaling." });
		shocks.push("stocks_down");
	}

	if (mentions.disaster) {
		chain.push({ step: chain.length + 1, event: "Emergency response and logistics constraints disrupt local activity.", category: "humanitarian", delay: "immediate" });
		uniquePush(regions, { region: "Affected local region", impact: "high", description: "Acute humanitarian and infrastructure pressure." });
		shocks.push("stocks_down");
	}

	if (mentions.trade) {
		chain.push({ step: chain.length + 1, event: "Retaliatory trade measures increase input costs and policy uncertainty.", category: "economic", delay: "2-6 weeks" });
		shocks.push("stocks_down");
	}

	if (chain.length === 0) {
		chain.push({ step: 1, event: "Risk sentiment turns cautious as scenario uncertainty rises.", category: "diplomacy", delay: "1-2 weeks" });
		chain.push({ step: 2, event: "Secondary effects emerge through energy, logistics, and policy channels.", category: "economic", delay: "2-8 weeks" });
		regions.push({ region: "Global", impact: "medium", description: "Broad uncertainty across policy and markets." });
	}

	const oil = mentions.oil || shocks.includes("oil_up") ? "up" : "stable";
	const gold = shocks.includes("gold_up") || mentions.middleEast ? "up" : "stable";
	const stocks = shocks.includes("stocks_down") || mentions.trade ? "down" : "stable";

	const severityBase = 4
		+ (mentions.middleEast ? 2 : 0)
		+ (mentions.disaster ? 2 : 0)
		+ (mentions.trade ? 1 : 0)
		+ (mentions.europe || mentions.asia ? 1 : 0);
	const severity = Math.max(1, Math.min(10, severityBase));
	const probability = Number(Math.max(0.35, Math.min(0.88, 0.42 + severity * 0.04)).toFixed(2));

	return {
		summary: "Heuristic simulation was used because AI providers are unavailable. The scenario indicates elevated geopolitical spillover risk with potential second-order effects on energy, trade, and market sentiment.",
		probability,
		severity,
		timeline: severity >= 7 ? "immediate to 1 month" : "1-3 months",
		chain_reactions: chain,
		market_impact: {
			oil,
			gold,
			stocks,
			description: "Risk-off bias is likely while uncertainty remains elevated.",
		},
		affected_regions: regions,
		fallback: true,
	};
};

// ---------- POST /api/chat ----------
router.post(
	"/chat",
	eventsLimiter,
	asyncHandler(async (req, res, next) => {
		const { message, history = [] } = req.body;
		if (!message || typeof message !== "string" || !message.trim()) {
			const err = new Error("Message is required");
			err.statusCode = 400;
			throw err;
		}

		logger.info(`POST /api/chat — "${message.slice(0, 60)}..."`, "ai.routes");

		// Build messages array with conversation history
		const messages = [
			{ role: "system", content: CHAT_SYSTEM_PROMPT },
			...history.slice(-10).map((m) => ({
				role: m.role === "assistant" ? "assistant" : "user",
				content: m.content,
			})),
			{ role: "user", content: message },
		];

		const result = await chat(messages, { maxTokens: 1024, temperature: 0.4 });

		res.json({
			success: true,
			reply: result.content,
			provider: result.provider,
			model: result.model,
		});
	})
);

// ---------- POST /api/simulate ----------
router.post(
	"/simulate",
	eventsLimiter,
	asyncHandler(async (req, res, next) => {
		const { scenario } = req.body;
		if (!scenario || typeof scenario !== "string" || !scenario.trim()) {
			const err = new Error("Scenario is required");
			err.statusCode = 400;
			throw err;
		}

		logger.info(`POST /api/simulate — "${scenario.slice(0, 60)}..."`, "ai.routes");

		const messages = [
			{ role: "system", content: SIMULATION_SYSTEM_PROMPT },
			{ role: "user", content: `Simulate this geopolitical scenario: ${scenario}` },
		];

		try {
			const result = await chat(messages, { maxTokens: 2048, temperature: 0.3 });
			const parsed = parseJSON(result.content);

			res.json({
				success: true,
				simulation: parsed,
				provider: result.provider,
				model: result.model,
			});
		} catch (err) {
			if (err.code === "LLM_AUTH_INVALID") {
				logger.warn("Simulation LLM unavailable due to invalid provider keys; using heuristic fallback", "ai.routes");
				return res.status(200).json({
					success: true,
					simulation: buildFallbackSimulation(scenario),
					provider: "fallback-heuristic",
					model: "rule-engine-v1",
				});
			}

			if (err.code === "LLM_JSON_PARSE_FAILED") {
				logger.warn("Simulation LLM returned malformed JSON; using heuristic fallback", "ai.routes");
				return res.status(200).json({
					success: true,
					simulation: buildFallbackSimulation(scenario),
					provider: "fallback-heuristic",
					model: "rule-engine-v1",
				});
			}

			throw err;
		}
	})
);

// ---------- POST /api/finance/correlations ----------
router.post(
	"/finance/correlations",
	eventsLimiter,
	asyncHandler(async (req, res, next) => {
		logger.info(
			"POST /api/finance/correlations — Fetched exclusively via Massive API",
			"ai.routes"
		);

		// Fetch real market data natively, completely bypassing the LLM
		const realMarketData = await getRealMarketData();

		if (!realMarketData || realMarketData.length === 0) {
			return res.json({
				success: true,
				data: {
					correlations: [],
					risk_level: "unknown",
					summary: "Live market data is currently unavailable from the Massive API.",
				},
				provider: "massive-api",
				model: "polygon-agg",
			});
		}

		// Map to the exact schema the frontend expects
		const correlations = realMarketData.map((m) => ({
			symbol: m.symbol,
			name: m.name,
			direction: m.direction,
			change_pct: m.changePct,
			// Provide a static reason since we bypass the LLM
			reason: `Live market trajectory recorded natively without AI sentiment.`,
		}));

		// Determine a static aggregate risk scale based purely on crude oil & SPX vectors
		const spx = correlations.find((c) => c.symbol === "SPX");
		const oil = correlations.find((c) => c.symbol === "CL");
		let risk = "medium";

		if ((spx?.change_pct || 0) < -1.5 || (oil?.change_pct || 0) > 2.0) {
			risk = "high";
		} else if ((spx?.change_pct || 0) > 1.0) {
			risk = "low";
		}

		res.json({
			success: true,
			data: {
				correlations,
				risk_level: risk,
				summary: "Live quantitative market movements tracked directly via Massive Financial Data.",
			},
			provider: "massive-api",
			model: "polygon-agg",
		});
	})
);

// ---------- GET /api/ai/status ----------
router.get(
	"/ai/status",
	asyncHandler(async (req, res, next) => {
		res.json({
			success: true,
			providers: getProviderStatus(),
		});
	})
);

module.exports = router;
