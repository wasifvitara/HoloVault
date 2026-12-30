// The bands that identify a Pokémon card, as fractions of a photo it fills, and
// how each is prepared. All tuning is here: raise READING with any change, so
// text kept from an older method is read again. The panel shows the same boxes.
// box    left, top, width, height
// tall   the card's height in pixels after enlargement
// mode   6 a block of text, 7 one line, 11 scattered text
export const READING = 1;
export const BANDS = [
  { of: "name", box: [0, 0.02, 1, 0.09], tall: 2475, contrast: 1, mode: "6" },
  { of: "name", box: [0.02, 0.02, 0.96, 0.09], tall: 2475, contrast: 1.6, mode: "11" },
  { of: "number", box: [0.03, 0.925, 0.42, 0.055], tall: 4950, contrast: 2.2, mode: "6" },
  { of: "number", box: [0.03, 0.938, 0.42, 0.03], tall: 4950, contrast: 2.2, mode: "7" },
  { of: "number", box: [0.03, 0.92, 0.45, 0.06], tall: 4125, contrast: 1.5, mode: "11" },
  // Cards from before 2017 carry the number on the right.
  { of: "number", box: [0.55, 0.925, 0.42, 0.055], tall: 4950, contrast: 2.2, mode: "6" },
  { of: "number", box: [0.55, 0.92, 0.42, 0.06], tall: 4125, contrast: 1.5, mode: "11" },
];
