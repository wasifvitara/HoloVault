// What is asked of Claude about one photo of a card, and what that costs. One
// source for both places that ask: the app, when the key is on the phone
// (src/claude.js), and the owner's server, when the key is there
// (supabase/functions/ask-claude). Plain JavaScript with no imports, so that
// both can load it.

// Raise ASKED with any change to SYSTEM, PROMPT or SCHEMA: answers to an earlier
// version are not used again.
export const ASKED = 1;
// Thinking counts too. Ample for an answer of about 50 tokens, and whoever keeps
// the budget sets money aside in proportion to it.
export const MAX_TOKENS = 2048;
export const SYSTEM =
  "You read photographs of Pokémon trading cards for a collector's catalogue. " +
  "Report what is printed on the card. The collector number is small print near " +
  "the bottom edge, such as 238/191, 4/102 or SWSH020. When something is hard to " +
  "read, give your best reading and lower the confidence; leave a field empty only " +
  "if nothing is there. In wear, list at most six things visible in this photo that " +
  'look like wear, each with where it is, such as "whitening along the top edge of ' +
  'the back", and leave the list empty if none is visible; do not grade the card or ' +
  "judge whether it is genuine.";
export const PROMPT = "Read this card.";
const text = { type: "string" };
export const SCHEMA = {
  type: "object",
  properties: {
    name: text,
    number: { ...text, description: "The part before any slash" },
    printed_total: {
      ...text,
      description: "The part after the slash, or empty",
    },
    set_name: { ...text, description: "Or empty" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    wear: { type: "array", items: text, maxItems: 6 },
  },
  required: [
    "name",
    "number",
    "printed_total",
    "set_name",
    "confidence",
    "wear",
  ],
  additionalProperties: false,
};

// The models offered, and Anthropic's prices for them on 1 January 2027 in
// nano-dollars (1e-9 US dollars) a token: input and output, then the same for a
// prompt over LONG_PROMPT tokens. The Android shell has the same table in
// android/java/Main.java, and a test keeps the two equal.
export const PRICES = {
  "claude-opus-5-6": [4000, 20000, 4000, 20000],
  "claude-sonnet-5-6": [2000, 10000, 2000, 10000],
  "claude-haiku-5-5": [100, 500, 500, 2500],
};
export const MODEL_IDS = Object.keys(PRICES);
// For any other model that answers: above everything Anthropic listed then.
export const OTHER_PRICE = [16000, 80000, 16000, 80000];
export const LONG_PROMPT = 100000;
// The most one image can come to on these models.
export const IMAGE_TOKENS = 4784;
// Room for what Anthropic adds to a prompt itself, such as its explanation of
// the answer's format.
export const ADDED_TOKENS = 2048;
