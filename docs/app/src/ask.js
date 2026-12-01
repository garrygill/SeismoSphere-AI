// Turning a typed question into one calculator call.
// Two interchangeable front ends produce the same small "intent" object:
//   1. a built-in rule parser (always available, instant), and
//   2. an optional open-source language model that runs on the visitor's GPU.
// Neither ever produces a number shown to the user: the app's calculators do that.

export const TOOLS = ["forecast", "short_term", "rank", "scenario", "compare", "recent", "explain", "none"];

const TOPICS = [
  ["predict", /\b(predict|prediction|predicted|when will|know when|warn(ing)? before)\b/],
  ["bvalue", /\bb[- ]?values?\b/],
  ["magnitude", /\b(magnitude|richter|moment scale)\b/],
  ["intensity", /\b(intensity|mmi|mercalli|shaking scale)\b/],
  ["mainshock", /\b(mainshock|aftershocks?|foreshocks?|declust\w*)\b/],
  ["model", /\b(model|trained|training|machine learning|ai|accura\w*|how (does|do) (it|this|you) work|reliab\w*|trust)\b/],
  ["magma", /\b(magma|lava|molten|mantle|core|plumes?|hotspots?|volcano(es)?)\b/],
  ["subduction", /\b(subduction|plate boundar\w*|plates?|tectonic\w*|faults?)\b/],
  ["gain", /\b(information gain|gain)\b/],
];

const num = (re, s) => { const m = s.match(re); return m ? parseFloat(m[1] || m[2]) : null; };

/** Rule-based reading of a question. `find` resolves place and country names (see app.js). */
export function parseQuestion(text, find) {
  const s = " " + text.toLowerCase().replace(/[“”"]/g, "").replace(/\s+/g, " ").trim() + " ";
  const out = { tool: "none" };
  out.magnitude = num(/\bm(?:ag(?:nitude)?)?\s*(?:≥|>=|>|of|at least|above|over)?\s*(\d(?:\.\d)?)(?!\d)/, s) ?? num(/(\d(?:\.\d)?)\s*(?:\+|or (?:larger|greater|more|bigger|above))?\s*(?:magnitude|mag\b)/, s);
  if (out.magnitude != null && (out.magnitude < 3 || out.magnitude > 9.9)) out.magnitude = null;
  if (out.magnitude == null) out.magnitude = /\b(mega ?quake|megathrust|great earthquake|catastrophic)\b/.test(s) ? 8 : /\b(big one|major|large|huge|massive|devastating|strong)\b/.test(s) ? 7 : null;
  out.years = num(/(\d{1,3})\s*(?:-\s*)?(?:years?|yrs?)\b/, s) ?? (/\b(decade)\b/.test(s) ? 10 : /\b(century)\b/.test(s) ? 50 : /\blifetime\b/.test(s) ? 50 : null);
  out.days = num(/(\d{1,3})\s*(?:-\s*)?days?\b/, s) ?? (/\b(today|tomorrow|24 hours|right now)\b/.test(s) ? 1 : /\b(this|next|coming) week\b/.test(s) ? 7 : /\b(this|next|coming) month\b/.test(s) ? 30 : null);
  out.depth_km = num(/(\d{1,3})\s*km\s*(?:deep|depth)|depth\s*(?:of\s*)?(\d{1,3})/, s);
  const radius = s.replace(/\d{1,3}\s*km\s*(?:deep|depth)/, "");
  out.radius_km = num(/(?:within|radius(?: of)?|inside)\s*(\d{2,4})\s*(?:km|kilomet)/, radius) ?? num(/(\d{2,4})\s*(?:km|kilomet)/, radius);
  const places = find.places(text), country = find.country(text);
  if (places[0]) out.place = places[0];
  if (places[1]) out.place_b = places[1];
  if (country) out.country = country;

  const asksWhat = /^ ?(what is|what's|whats|what are|what does|explain|define|how does|how do|how is|why|can |could |is it possible|do you|does this)/.test(s.trimStart());
  const topic = TOPICS.find(([, re]) => re.test(s));
  if (/\b(predict|prediction|when will)\b/.test(s) && !out.place) return { tool: "explain", topic: "predict" };
  if (asksWhat && topic && !out.place && !out.country && out.magnitude == null) return { tool: "explain", topic: topic[0] };

  if (/\b(what if|scenario|simulate|shaking|hits?|hit by|struck|strikes?|damage|happens? if)\b/.test(s) && out.place) out.tool = "scenario";
  else if (out.place && out.place_b && /\b(vs\.?|versus|compare|compared|or|than|safer|riskier|worse)\b/.test(s)) out.tool = "compare";
  else if (/\b(which|what) (city|cities|places?|towns?)\b|\b(top|rank|ranking|most at risk|highest|most dangerous|riskiest|safest|list)\b/.test(s)) {
    out.tool = "rank"; out.by = /\b(people|population|exposed|exposure|how many)\b/.test(s) ? "people" : "chance";
  } else if (/\b(latest|recent|recently|just happened|happening|last (24 hours|day|week|few days)|any earthquakes?|where did|what happened)\b/.test(s) && !/\b(chance|probab\w*|odds|risk|likel\w*)\b/.test(s)) out.tool = "recent";
  else if (out.place && (out.days != null || /\b(aftershocks?|short[- ]term|right now|soon|this week|this month)\b/.test(s))) out.tool = "short_term";
  else if (out.place) out.tool = "forecast";
  else if (out.country) { out.tool = "rank"; out.by = "chance"; }
  else if (topic) return { tool: "explain", topic: topic[0] };
  return out;
}

/** Keep only fields the calculators understand, with safe types. Anything odd is dropped. */
export function sanitizeIntent(raw, find) {
  if (!raw || typeof raw !== "object" || !TOOLS.includes(raw.tool)) return null;
  const out = { tool: raw.tool }, n = (v, lo, hi) => (typeof v === "number" && isFinite(v) && v >= lo && v <= hi ? v : null);
  for (const [k, lo, hi] of [["magnitude", 3, 9.9], ["years", 1, 200], ["days", 1, 365], ["radius_km", 10, 2000], ["depth_km", 1, 700]]) { const v = n(raw[k], lo, hi); if (v != null) out[k] = v; }
  for (const k of ["place", "place_b"]) if (typeof raw[k] === "string" && raw[k].trim()) { const p = find.places(raw[k])[0]; if (p) out[k] = p; }
  if (typeof raw.country === "string") { const c = find.country(raw.country); if (c) out.country = c; }
  if (raw.by === "people" || raw.by === "chance") out.by = raw.by;
  if (typeof raw.topic === "string" && TOPICS.some((t) => t[0] === raw.topic)) out.topic = raw.topic;
  if (["forecast", "short_term", "scenario"].includes(out.tool) && !out.place) return null;
  if (out.tool === "compare" && !(out.place && out.place_b)) return null;
  if (out.tool === "explain" && !out.topic) return null;
  return out;
}

const SYSTEM = `You convert a user's question about earthquakes into ONE JSON object that selects a calculator. You never answer the question yourself and you never output numbers; the app reads numbers from the question itself.
Output only JSON with these keys:
"tool": one of "forecast" (long-term chance near a place), "short_term" (chance in the coming days or weeks, aftershocks), "rank" (which cities are most at risk), "scenario" (shaking if a given earthquake happened), "compare" (two places), "recent" (earthquakes that just happened), "explain" (a concept), "none" (not about earthquakes).
Optional keys, only when the user stated them: "place" (city name), "place_b" (second city), "country" (country name), "by" ("chance" or "people"), "topic" (one of: predict, bvalue, magnitude, intensity, mainshock, model, magma, subduction, gain).
Examples:
Q: how likely is a big one near tokyo in my lifetime -> {"tool":"forecast","place":"Tokyo"}
Q: Which Chilean cities should worry most? -> {"tool":"rank","country":"Chile","by":"chance"}
Q: what would a 7.5 under Istanbul do -> {"tool":"scenario","place":"Istanbul"}
Q: is Lima or Santiago riskier for magnitude 8 -> {"tool":"compare","place":"Lima","place_b":"Santiago"}
Q: any aftershock danger around Anchorage this week? -> {"tool":"short_term","place":"Anchorage"}
Q: can you tell me when the next quake will be -> {"tool":"explain","topic":"predict"}
Q: best pizza in Rome -> {"tool":"none"}`;

export const LLM = {
  lib: "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/lib/index.js",
  models: [
    { id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC", needsF16: true },
    { id: "Qwen2.5-1.5B-Instruct-q4f32_1-MLC", needsF16: false },
  ],
  name: "Qwen2.5 1.5B Instruct (Apache-2.0)",
  size: "about 1 GB",
};

export class LanguageModel {
  static async support() {
    if (!navigator.gpu) return { ok: false, why: "This browser has no WebGPU, so a language model cannot run in it." };
    let adapter = null;
    try { adapter = await navigator.gpu.requestAdapter(); } catch (e) { /* fall through */ }
    if (!adapter) return { ok: false, why: "No usable graphics processor was found for WebGPU." };
    return { ok: true, f16: adapter.features.has("shader-f16") };
  }

  async load(onProgress) {
    const sup = await LanguageModel.support();
    if (!sup.ok) throw new Error(sup.why);
    const webllm = await import(/* @vite-ignore */ LLM.lib);
    const model = LLM.models.find((m) => !m.needsF16 || sup.f16);
    this.modelId = model.id;
    this.engine = await webllm.CreateMLCEngine(model.id, { initProgressCallback: (p) => onProgress && onProgress(p.progress || 0, p.text || "") });
  }

  /** Ask the model for an intent. Returns the raw parsed JSON, or null if it produced none. */
  async toIntent(question) {
    const r = await this.engine.chat.completions.create({
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: "Q: " + question.slice(0, 300) + " ->" }],
      temperature: 0, max_tokens: 120, response_format: { type: "json_object" },
    });
    try { return JSON.parse(r.choices[0].message.content); } catch (e) { return null; }
  }
}

export const EXPLAIN = {
  predict: ["Can earthquakes be predicted?", "No. Nobody can say when or exactly where an earthquake will strike, and this tool cannot either. What can be estimated is how often earthquakes of a given size happen in a place over years to decades. That long-term rate is what the forecast shows. After a large earthquake the chance of more nearby is raised for days to months, which the short-term outlook estimates."],
  bvalue: ["What is a b-value?", "It describes how quickly earthquake numbers fall as size grows. A b-value of 1 means ten times fewer earthquakes for each whole step up in magnitude. Places with a low b-value have a larger share of big earthquakes. The forecast uses a local b-value to extend from magnitude 5 to larger sizes."],
  magnitude: ["What is magnitude?", "Magnitude measures the energy an earthquake releases at its source. Each whole step is about 32 times more energy, so a magnitude 7 releases about 1,000 times the energy of a magnitude 5. It is one number for the whole earthquake, unlike intensity, which changes from place to place."],
  intensity: ["What is shaking intensity?", "Intensity (the Modified Mercalli scale, I to X) describes how strong the shaking is at one location. It falls with distance from the earthquake and depends on depth and local ground. VI is strong with light damage, VIII is severe, IX and above is violent. The Scenario tab estimates it with a published equation."],
  mainshock: ["Mainshocks and aftershocks", "A large earthquake is usually followed by many smaller ones nearby, called aftershocks, whose rate fades over days to years. The long-term forecast is trained on mainshocks only, with aftershock clusters removed, so it describes the steady background. The short-term outlook adds the fading aftershock rate back in."],
  model: ["How the model works", "It is a machine-learned map of how often earthquakes start in each half-degree cell of the Earth. It learns from the earthquake record since 1973, mapped active faults and the speed of plate boundaries. It was tested on a decade it had never seen and beat the standard smoothing method by a modest, measured margin. The Model tab has the numbers and the limits."],
  magma: ["Where is the magma?", "Almost none of the Earth's interior is molten. The mantle is solid rock that flows very slowly. Magma forms in small pockets above sinking plates, under spreading ridges and over hotspots. The only fully liquid layer is the outer core, which is molten iron. The Interior tab shows this."],
  subduction: ["Plates and faults", "The Earth's outer shell is broken into plates that move a few centimetres a year. Most earthquakes happen where plates meet: one plate sinking under another (subduction), plates sliding past each other, or plates pulling apart. Faults are the fractures where that motion is released."],
  gain: ["What is information gain?", "It scores a forecast by how much probability it gave to the earthquakes that actually happened, compared with a reference forecast. A gain of +0.12 per earthquake means each test earthquake was about 13% more likely under the model than under the reference."],
};
