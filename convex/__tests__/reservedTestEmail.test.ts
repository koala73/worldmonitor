import { describe, expect, test } from "vitest";
import { isReservedTestEmailDomain } from "../broadcast/_reservedTestEmail";

describe("isReservedTestEmailDomain", () => {
  test.each([
    "person@example.com",
    "Person@Example.COM",
    "person@example.org",
    "person@example.net",
    "person@news.example.com",
    "person@a.b.example.org",
    "person@example",
    "person@sub.example",
    "person@test",
    "person@sub.test",
    "person@invalid",
    "person@foo.invalid",
    "person@localhost",
    "person@db.localhost",
    "person@foo@example.com",
    "person@example.com.",
  ])("matches %s", (email) => {
    expect(isReservedTestEmailDomain(email)).toBe(true);
  });

  test.each([
    "person@example.com.au",
    "person@myexample.com",
    "person@notexample.com",
    "person@example.co",
    "person@example.commercial",
    "person@sub.example.com.au",
    "person@test.com",
    "person@testing.com",
    "person@invalid.com",
    "person@localhost.localdomain",
    "person@gmail.com",
    "person@worldmonitor.app",
    "",
    "no-at",
    "person@",
    "@",
  ])("does not match %s", (email) => {
    expect(isReservedTestEmailDomain(email)).toBe(false);
  });
});
