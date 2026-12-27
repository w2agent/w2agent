import type { ExtractedLocalBusiness } from "../../generate/local-business.js";
import {
  extractLocalBusinessFromJsonLd,
  extractLocalBusinessFromMicrodata,
} from "../../generate/local-business.js";
import { linksLike, pageFact } from "../../shared/page-facts.js";
import { parseRobots } from "../../shared/robots.js";
import { DetailRows } from "../shared/detail-rows.js";
import type { Check } from "../types.js";

const BOOKING_PLATFORMS = [
  "opentable.com",
  "resy.com",
  "calendly.com",
  "acuityscheduling.com",
  "booksy.com",
  "vagaro.com",
  "mindbodyonline.com",
];

const BOOKING_PATH_RE = /\/(book|appointment|reserve|schedule)(\/|$|\?)/i;
const bookingLinks = linksLike(
  ({ hostname, pathname }) =>
    BOOKING_PATH_RE.test(pathname) || BOOKING_PLATFORMS.some((p) => hostname.includes(p)),
);
const hasBookingEmbed = pageFact((_page, { $ }) =>
  $("iframe[src]")
    .toArray()
    .some((el) => BOOKING_PLATFORMS.some((p) => ($(el).attr("src") || "").includes(p))),
);

function countNapFields(extracted: Partial<ExtractedLocalBusiness>): number {
  let count = 0;
  if (extracted.name) count++;
  if (extracted.address && Object.values(extracted.address).some(Boolean)) count++;
  if (extracted.phone) count++;
  return count;
}

const structuredNap = pageFact((page, { $, jsonLd, canonical }) => {
  const found = [
    extractLocalBusinessFromJsonLd(jsonLd, page.url, canonical),
    extractLocalBusinessFromMicrodata($, page.url, canonical),
  ].flatMap((business) => (business ? [countNapFields(business)] : []));
  return found.length > 0 ? Math.max(...found) : undefined;
});

export const localBusinessNapStructured: Check = {
  id: "local-business-nap-structured",
  name: "NAP data is in structured markup",
  category: "structured-data",
  weight: 2,
  severity: "warning",
  run: (pages) => {
    let bestNapCount = 0;
    let foundStructured = false;

    for (const page of pages) {
      const nap = structuredNap(page);
      if (nap === undefined) continue;
      foundStructured = true;
      bestNapCount = Math.max(bestNapCount, nap);
    }

    if (!foundStructured) {
      return {
        id: "local-business-nap-structured",
        name: "NAP data is in structured markup",
        category: "structured-data",
        status: "skip",
        score: 0,
        maxScore: 100,
        weight: 2,
        message: "No LocalBusiness structured data detected",
        severity: "warning",
      };
    }

    const score = Math.round((bestNapCount / 3) * 100);

    return {
      id: "local-business-nap-structured",
      name: "NAP data is in structured markup",
      category: "structured-data",
      status: score === 100 ? "pass" : "partial",
      score,
      maxScore: 100,
      weight: 2,
      message:
        score === 100
          ? "Name, address, and phone all present in structured markup"
          : `${bestNapCount}/3 NAP fields present in structured markup (name, address, phone)`,
      severity: "warning",
      fixSnippet:
        score < 100
          ? `<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "LocalBusiness",\n  "name": "Business Name",\n  "address": {\n    "@type": "PostalAddress",\n    "streetAddress": "123 Main St",\n    "addressLocality": "City",\n    "addressRegion": "ST",\n    "postalCode": "12345"\n  },\n  "telephone": "+1-555-000-0000"\n}\n</script>`
          : undefined,
    };
  },
};

/** Undefined when the JSON-LD of the page names no business. */
const hasStructuredHours = pageFact((page, { jsonLd, canonical }) => {
  const business = extractLocalBusinessFromJsonLd(jsonLd, page.url, canonical);
  return business ? (business.hours?.length ?? 0) > 0 : undefined;
});

export const localBusinessHoursJsonLd: Check = {
  id: "local-business-hours-jsonld",
  name: "Business hours in JSON-LD",
  category: "structured-data",
  weight: 1.5,
  severity: "warning",
  run: (pages) => {
    let foundJsonLd = false;
    let hasHours = false;

    for (const page of pages) {
      const hours = hasStructuredHours(page);
      if (hours === undefined) continue;
      foundJsonLd = true;
      if (hours) {
        hasHours = true;
        break;
      }
    }

    if (!foundJsonLd) {
      return {
        id: "local-business-hours-jsonld",
        name: "Business hours in JSON-LD",
        category: "structured-data",
        status: "skip",
        score: 0,
        maxScore: 100,
        weight: 1.5,
        message: "No LocalBusiness JSON-LD detected",
        severity: "warning",
      };
    }

    return {
      id: "local-business-hours-jsonld",
      name: "Business hours in JSON-LD",
      category: "structured-data",
      status: hasHours ? "pass" : "fail",
      score: hasHours ? 100 : 0,
      maxScore: 100,
      weight: 1.5,
      message: hasHours
        ? "openingHoursSpecification found in LocalBusiness JSON-LD"
        : "LocalBusiness JSON-LD found but openingHoursSpecification is missing",
      severity: "warning",
      fixSnippet: !hasHours
        ? `<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "LocalBusiness",\n  "name": "Business Name",\n  "openingHoursSpecification": [\n    {\n      "@type": "OpeningHoursSpecification",\n      "dayOfWeek": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],\n      "opens": "09:00",\n      "closes": "17:00"\n    }\n  ]\n}\n</script>`
        : undefined,
    };
  },
};

export const localBusinessBookingAccessible: Check = {
  id: "local-business-booking-accessible",
  name: "Booking link is agent-accessible",
  category: "bot-accessibility",
  weight: 1.5,
  severity: "warning",
  run: (pages, metadata) => {
    const bookingPaths = new Set<string>();
    let hasExternalBooking = false;

    const baseOrigin = new URL(metadata.baseUrl).origin;

    for (const page of pages) {
      for (const href of bookingLinks(page)) {
        try {
          const url = new URL(href, metadata.baseUrl);
          if (url.origin === baseOrigin) {
            if (BOOKING_PATH_RE.test(url.pathname)) {
              bookingPaths.add(url.pathname);
            }
          } else {
            if (BOOKING_PLATFORMS.some((p) => url.hostname.includes(p))) {
              hasExternalBooking = true;
            }
          }
        } catch {
          // skip invalid URLs
        }
      }

      if (hasBookingEmbed(page)) hasExternalBooking = true;
    }

    if (bookingPaths.size === 0 && !hasExternalBooking) {
      return {
        id: "local-business-booking-accessible",
        name: "Booking link is agent-accessible",
        category: "bot-accessibility",
        status: "skip",
        score: 0,
        maxScore: 100,
        weight: 1.5,
        message: "No booking URLs or embeds found",
        severity: "warning",
      };
    }

    if (bookingPaths.size === 0 && hasExternalBooking) {
      return {
        id: "local-business-booking-accessible",
        name: "Booking link is agent-accessible",
        category: "bot-accessibility",
        status: "pass",
        score: 100,
        maxScore: 100,
        weight: 1.5,
        message: "External booking platform linked or embedded",
        severity: "warning",
      };
    }

    const blockedPaths = new DetailRows();

    if (metadata.robotsTxt) {
      const robots = parseRobots(`${metadata.baseUrl}/robots.txt`, metadata.robotsTxt);
      for (const path of bookingPaths) {
        const fullUrl = `${metadata.baseUrl}${path}`;
        // Undefined when the rules are too costly to match: that is no evidence of a block.
        if (robots.isAllowed(fullUrl, "*") === false) {
          blockedPaths.add(path);
        }
      }
    }

    const score =
      blockedPaths.count === 0
        ? 100
        : Math.round(((bookingPaths.size - blockedPaths.count) / bookingPaths.size) * 100);

    return {
      id: "local-business-booking-accessible",
      name: "Booking link is agent-accessible",
      category: "bot-accessibility",
      status: score === 100 ? "pass" : score > 0 ? "partial" : "fail",
      score,
      maxScore: 100,
      weight: 1.5,
      message:
        blockedPaths.count === 0
          ? `${bookingPaths.size} booking URL(s) found and accessible to agents`
          : `${blockedPaths.count} booking path(s) blocked by robots.txt: ${blockedPaths.join(", ")}`,
      severity: "warning",
    };
  },
};

export const localBusinessChecks: Check[] = [
  localBusinessNapStructured,
  localBusinessHoursJsonLd,
  localBusinessBookingAccessible,
];
