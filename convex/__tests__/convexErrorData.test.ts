import { describe, expect, test } from "vitest";
import { extractConvexErrorCode, parseConvexErrorData } from "../lib/convexErrorData";

const encode = (value: unknown) => JSON.stringify(value);

describe("parseConvexErrorData / extractConvexErrorCode", () => {
  const cases: Array<[string, unknown, unknown, string | null]> = [
    ["object data (in-process)", { kind: "X" }, { kind: "X" }, "X"],
    ["single-encoded string code", encode("PRO_REQUIRED"), "PRO_REQUIRED", "PRO_REQUIRED"],
    ["single-encoded {code}", encode({ code: "X", message: "m" }), { code: "X", message: "m" }, "X"],
    [
      "double-encoded {kind} across two hops",
      encode(encode({ kind: "ACCOUNT_DELETION_IN_PROGRESS" })),
      { kind: "ACCOUNT_DELETION_IN_PROGRESS" },
      "ACCOUNT_DELETION_IN_PROGRESS",
    ],
    ["double-encoded string code", encode(encode("PRO_REQUIRED")), "PRO_REQUIRED", "PRO_REQUIRED"],
    ["non-JSON string", "PRO_REQUIRED", "PRO_REQUIRED", "PRO_REQUIRED"],
    ["single-encoded code that is itself numeric text", encode("123"), "123", "123"],
    ["single-encoded code that is itself boolean text", encode("true"), "true", "true"],
    ["missing data", undefined, null, null],
  ];

  test.each(cases)("%s", (_label, data, expectedData, expectedCode) => {
    const err = { data };
    expect(parseConvexErrorData(err)).toEqual(expectedData);
    expect(extractConvexErrorCode(err)).toBe(expectedCode);
  });

  test("a thrown value without data yields null", () => {
    expect(parseConvexErrorData(undefined)).toBeNull();
    expect(extractConvexErrorCode(new Error("boom"))).toBeNull();
  });
});
