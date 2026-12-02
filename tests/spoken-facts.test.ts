import assert from "node:assert/strict";
import test from "node:test";
import { prepareSpokenSource, spokenTranscriptIssue } from "../src/voice/spoken-reply.js";

test("the local transcript check accepts ordinary speech within the length limit in different languages", () => {
  for (const transcript of ["", " \n\t "]) {
    assert.equal(spokenTranscriptIssue(transcript), "transcript_missing");
  }
  for (const transcript of ["C’est la deuxième proposition.", "七百五十グラムです。", "7.40 CHF", "Say yes.".repeat(100)]) {
    assert.equal(spokenTranscriptIssue(transcript), undefined, transcript);
  }
  assert.equal(spokenTranscriptIssue("a".repeat(801)), "transcript_length");
});

test("private values, copyable references, links and internal redaction markers stay out of audio", () => {
  const inputs = ["https://shop.example/checkout", "https://shop.example/#token=fixture",
    "Bearer fixture-test-value", "OTP: 123456", "0123456789abcdef01234567", "code promo HIVER10"];
  for (const input of inputs) {
    assert.equal(spokenTranscriptIssue(input), "protected_detail", input);
    const marker = prepareSpokenSource(input).text;
    assert.equal(spokenTranscriptIssue(marker), "protected_detail", marker);
  }
  assert.equal(spokenTranscriptIssue("The link is in your chat."), undefined);
});
