import type { SeparatorDef, StatusLineSeparatorStyle } from "./types.js";
import { getSeparatorChars, type SeparatorChars } from "./icons.js";

/**
 * The separator for a style. `chars` defaults to the icon set the terminal's
 * font supports and is a parameter so a test can hand in markers it can tell
 * apart: which glyphs a style picks is a rule about styles, not about fonts.
 */
export function getSeparator(
  style: StatusLineSeparatorStyle,
  chars: SeparatorChars = getSeparatorChars(),
): SeparatorDef {
  switch (style) {
    case "powerline":
      return {
        left: chars.powerlineLeft,
        right: chars.powerlineRight,
        endCaps: {
          left: chars.powerlineRight,
          right: chars.powerlineLeft,
          useBgAsFg: true,
        },
      };

    case "powerline-thin":
      return {
        left: chars.powerlineThinLeft,
        right: chars.powerlineThinRight,
        endCaps: {
          left: chars.powerlineRight,
          right: chars.powerlineLeft,
          useBgAsFg: true,
        },
      };

    case "slash":
      return { left: ` ${chars.slash} `, right: ` ${chars.slash} ` };

    case "pipe":
      return { left: ` ${chars.pipe} `, right: ` ${chars.pipe} ` };

    case "block":
      return { left: chars.block, right: chars.block };

    case "none":
      return { left: chars.space, right: chars.space };

    case "ascii":
      return { left: chars.asciiLeft, right: chars.asciiRight };

    case "dot":
      return { left: chars.dot, right: chars.dot };

    case "chevron":
      return { left: "›", right: "‹" };

    case "star":
      return { left: "✦", right: "✦" };

    default:
      return getSeparator("powerline-thin", chars);
  }
}
