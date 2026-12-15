import { describe, expect, test } from "vitest";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import {
  buildLifecycleEmail,
  collectLifecycleCopyStrings,
  findThreeWordOverlaps,
  LIFECYCLE_STAGES,
  type LifecycleEmailInput,
} from "../lifecycle/copy";

const SAMPLE_UNSUBSCRIBE_URL = "https://example.convex.site/unsubscribe?token=test";
const PRO_MONTHLY_CENTS = PRODUCT_CATALOG.pro_monthly!.priceCents!;

function sampleInputFor(stage: (typeof LIFECYCLE_STAGES)[number]): LifecycleEmailInput {
  switch (stage) {
    case "s0":
      return { stage: "s0", unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL };
    case "s1":
      return { stage: "s1", unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL };
    case "s2":
      return {
        stage: "s2",
        proMonthlyPriceCents: PRO_MONTHLY_CENTS,
        unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
      };
    case "s3":
      return {
        stage: "s3",
        proMonthlyPriceCents: PRO_MONTHLY_CENTS,
        unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
      };
    case "s4":
      return {
        stage: "s4",
        countryCode: "UA",
        countryName: "Ukraine",
        eventCount: 5,
        highlights: [
          "Energy grid operators restore transmission lines after overnight strikes",
          "Black Sea grain corridor reports steady outbound bulk traffic",
          "Regional air defense alerts issued across eastern oblasts",
        ],
        unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
      };
  }
}

describe("signup lifecycle copy and competitor overlap checker (#11549)", () => {
  test("every stage S0-S4 renders valid HTML + plain text, canonical host links, and zero ref params", () => {
    for (const stage of LIFECYCLE_STAGES) {
      const built = buildLifecycleEmail(sampleInputFor(stage));
      expect(built.subject.length).toBeGreaterThan(8);
      expect(built.preheader.length).toBeGreaterThan(8);
      expect(built.html).toContain("<!DOCTYPE html>");
      expect(built.html).toContain("WORLD MONITOR");
      expect(built.html).toContain(SAMPLE_UNSUBSCRIBE_URL);
      expect(built.text).toContain(SAMPLE_UNSUBSCRIBE_URL);
      expect(built.ctaUrl).toMatch(/^https:\/\/www\.worldmonitor\.app\//);
      expect(built.ctaUrl).toContain(`utm_content=${stage}`);
      expect(built.html).not.toMatch(/[?&](?:ref|wm_referral)=/i);
      expect(built.text).not.toMatch(/[?&](?:ref|wm_referral)=/i);
    }
  });

  test("S0 keeps Day 0 focused on watch setup + Pro plans, S1 offers the Day-2+ digest trial, S2 quotes canonical Pro price, and S4 links the followed country", () => {
    const s0 = buildLifecycleEmail(sampleInputFor("s0"));
    expect(s0.ctaUrl).toContain("/dashboard?settings=notifications");
    expect(s0.ctaUrl).not.toContain("action=start-digest-trial");
    expect(s0.html).not.toContain("action=start-digest-trial");
    expect(s0.html).toContain("/pro?");

    const s1 = buildLifecycleEmail(sampleInputFor("s1"));
    expect(s1.ctaUrl).toContain("/dashboard?action=start-digest-trial");
    expect(s1.ctaUrl).toContain("utm_content=s1");

    const s1Ineligible = buildLifecycleEmail({
      stage: "s1",
      trialEligible: false,
      unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
    });
    expect(s1Ineligible.ctaUrl).toContain("/dashboard?settings=notifications");
    expect(s1Ineligible.ctaUrl).not.toContain("action=start-digest-trial");
    expect(s1Ineligible.html).not.toContain("action=start-digest-trial");
    expect(s1Ineligible.ctaUrl).toContain("utm_content=s1");

    const expectedCanonicalUsd = `$${(PRO_MONTHLY_CENTS / 100).toFixed(2)}`;
    const s2 = buildLifecycleEmail(sampleInputFor("s2"));
    expect(s2.html).toContain(expectedCanonicalUsd);
    expect(s2.text).toContain(expectedCanonicalUsd);
    expect(s2.ctaUrl).toContain("/pro?");

    const customPriceCents = PRO_MONTHLY_CENTS + 1000;
    const expectedCustomUsd = `$${(customPriceCents / 100).toFixed(2)}`;
    const s2CustomPrice = buildLifecycleEmail({
      stage: "s2",
      proMonthlyPriceCents: customPriceCents,
      trialEndsAt: Date.parse("2026-12-17T12:00:00Z"),
      unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
    });
    expect(s2CustomPrice.html).toContain(expectedCustomUsd);
    expect(s2CustomPrice.html).not.toContain(expectedCanonicalUsd);
    expect(s2CustomPrice.subject).toContain("17 Dec 2026");
    expect(s2CustomPrice.html).toContain("17 Dec 2026");
    expect(s2CustomPrice.subject.toLowerCase()).not.toContain("tomorrow");

    const s2Promo = buildLifecycleEmail({
      stage: "s2",
      proMonthlyPriceCents: PRO_MONTHLY_CENTS,
      promoPriceCents: 1999,
      trialEndsAt: Date.parse("2026-12-17T12:00:00Z"),
      unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
    });
    expect(s2Promo.subject).toContain("$19.99 for your first month");
    expect(s2Promo.subject).not.toContain("$19.99/mo");

    const s4 = buildLifecycleEmail(sampleInputFor("s4"));
    expect(s4.ctaUrl).toContain("/dashboard?country=UA");
    expect(s4.html).toContain("Ukraine");
    expect(s4.text).toContain("5");

    const s4Capped = buildLifecycleEmail({
      stage: "s4",
      countryCode: "UA",
      countryName: "Ukraine",
      eventCount: 50,
      eventCountCapped: true,
      highlights: ["Corridor update"],
      unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
    });
    expect(s4Capped.subject).toContain("50+ new developments");
    expect(s4Capped.text).toContain("50+ developments");

    const s4Escaped = buildLifecycleEmail({
      stage: "s4",
      countryCode: "UA",
      countryName: 'Ukraine <script>alert("x")</script>',
      eventCount: 1,
      highlights: ['<img src=x onerror=alert(1)> & "quote"'],
      unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL,
    });
    expect(s4Escaped.html).not.toContain("<script>");
    expect(s4Escaped.html).not.toContain("<img src=x");
    expect(s4Escaped.html).toContain("&lt;script&gt;");
    expect(s4Escaped.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("findThreeWordOverlaps flags synthetic 3-word matches and passes distinct copy", () => {
    const allCopy = collectLifecycleCopyStrings([
      ...LIFECYCLE_STAGES.map((stage) => sampleInputFor(stage)),
      { stage: "s1", trialEligible: false, unsubscribeUrl: SAMPLE_UNSUBSCRIBE_URL },
    ]);
    expect(allCopy.length).toBeGreaterThanOrEqual(LIFECYCLE_STAGES.length * 3);

    // Distinct synthetic rival strings have zero 3-word overlap
    const distinctRivalStrings = [
      "Unlock enterprise geopolitical dashboards with bespoke executive briefings today",
      "Your complimentary access window closes shortly unless billing resumes",
      "Discover curated sovereign intelligence alerts tailored exclusively for analysts",
    ];
    expect(findThreeWordOverlaps(allCopy, distinctRivalStrings)).toEqual([]);

    // Injecting an exact 3-word phrase from our S0 subject/body triggers detection
    const s0 = buildLifecycleEmail(sampleInputFor("s0"));
    const words = s0.text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    const stolenPhrase = words.slice(0, 3).join(" ");
    const overlapping = findThreeWordOverlaps(allCopy, [
      `Completely different opening ${stolenPhrase.toUpperCase()}! And different ending.`,
    ]);
    expect(overlapping).toContain(stolenPhrase);
  });
});
