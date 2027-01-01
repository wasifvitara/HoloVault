// Finds the printing for one card after another, off the interface thread: it means
// comparing what was read with every card in the index, which takes long enough on a
// phone to be felt. The same functions as the single-card panel, on the same cards in
// the same order.
//   { index, saved }          the file catalogue.json, and the cards on this phone
//   { id, own, reading, told }   answered with { id, ...match() }
import {
  asRead,
  boxesFor,
  certain,
  doubtsIn,
  openIndex,
  parse,
  rank,
} from "./identify.js";

let cards = [];
function match({ own, reading, told }) {
  const parsed = parse(reading || {}, cards),
    boxes = boxesFor(own, parsed, told),
    { n, sure, heard, claudeName, claudeNumber } = asRead(boxes),
    name = boxes.name.replace(/#/g, " ").trim(),
    { best, kind, tied } = rank({ name, sure, number: n, heard }, cards),
    doubts = doubtsIn(boxes);
  return {
    best,
    kind,
    tied,
    doubts,
    certain: certain({ best, kind, tied }, doubts),
    name,
    number: n?.text || "",
    // Whose words they are: "claude", "owner", "phone" or "".
    nameBy: claudeName
      ? "claude"
      : boxes.ownName
        ? "owner"
        : name
          ? "phone"
          : "",
    numberBy: claudeNumber ? "claude" : n ? "phone" : "",
  };
}
onmessage = ({ data }) => {
  if ("index" in data) {
    cards = [...data.saved, ...(data.index ? openIndex(data.index) : [])];
    return;
  }
  try {
    postMessage({ id: data.id, ...match(data) });
  } catch (e) {
    postMessage({ id: data.id, failed: String(e?.message || e) });
  }
};
