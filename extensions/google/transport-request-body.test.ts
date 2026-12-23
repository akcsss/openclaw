import { expect, it } from "vitest";
import { serializeGoogleRequest } from "./transport-request-body.js";

it.each([
  { first: 8_000_000, last: 12_000_000, kept: "newest" },
  { first: 2_000_000, last: 20_000_000, kept: "earlier" },
])("keeps the $kept Google tool round that fits", ({ first, last, kept }) => {
  const part = (size: number) => ({
    inlineData: { mimeType: "audio/wav", data: "A".repeat(size) },
  });
  const previous = part(first);
  const newest = part(last);
  const contents = [
    { role: "user", parts: [previous] },
    { role: "model", parts: [{ text: "next" }] },
    { role: "user", parts: [newest] },
  ];
  const body = serializeGoogleRequest({ contents }, [], undefined, new WeakSet([previous, newest]));
  expect(body.length).toBeLessThan(20_000_000);
  expect("inlineData" in previous).toBe(kept === "earlier");
  expect("inlineData" in newest).toBe(kept === "newest");
});
