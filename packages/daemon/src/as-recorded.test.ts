import { describe, expect, it } from "vitest";
import { asRecorded } from "./test-support.js";

/**
 * The goldens' paths, on a machine that joins paths with a backslash.
 *
 * `setup-transcript.test.ts` and `status-json.test.ts` compare a command's
 * words with a recording made where paths use "/". Both were red on
 * windows-latest from the night they landed, on separators alone, and nobody
 * saw it because a push to main runs Ubuntu only. `asRecorded` is what makes
 * them say the same thing on every platform, and its Windows branch never
 * runs on the machines this suite is written on. So it is run here by hand,
 * with the separator passed in.
 */
describe("a recorded path, on a machine that prints backslashes", () => {
  it("puts a path under the marker back into the recording's spelling", () => {
    expect(
      asRecorded("Wrote <root>\\config.json\n  next", "<root>", "\\"),
    ).toBe("Wrote <root>/config.json\n  next");
  });

  it("follows the path as deep as it goes, and stops at the white space", () => {
    expect(
      asRecorded(
        "full log: <HOME>\\.byollm\\ingress.log — `byollm logs` reads it",
        "<HOME>",
        "\\",
      ),
    ).toBe("full log: <HOME>/.byollm/ingress.log — `byollm logs` reads it");
  });

  it("handles a marker at the very end, and every marker in the text", () => {
    expect(asRecorded("<root>\\a.json and <root>\\b\\c", "<root>", "\\")).toBe(
      "<root>/a.json and <root>/b/c",
    );
  });

  it("leaves a backslash that is not under the marker exactly as it was", () => {
    /* The command's own words are never touched: a recording that differs
       anywhere but in a path under the temp directory still fails. */
    expect(asRecorded("run C:\\tools\\x then <root>\\a", "<root>", "\\")).toBe(
      "run C:\\tools\\x then <root>/a",
    );
  });

  it("changes nothing where paths already use the recording's separator", () => {
    const text = "Wrote <root>/config.json, not <root>\\odd";
    expect(asRecorded(text, "<root>", "/")).toBe(text);
  });
});
