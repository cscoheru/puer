/**
 * 新账号发帖闸门的纯函数用例（查库部分不做单测，纯函数钉住口径）。
 *
 * Run: npm run test:unit
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldReviewNewAuthor, NEW_ACCOUNT_REVIEW_WINDOW_MS } from "./new-account-gate.ts";

const NOW = Date.UTC(2026, 11, 3, 0, 0, 0);
const hoursAgo = (h: number) => new Date(NOW - h * 60 * 60 * 1000);

test("shouldReviewNewAuthor: Lv.0 且 24h 内注册 → 送审", () => {
  assert.equal(shouldReviewNewAuthor({ level: 0, createdAt: hoursAgo(0.1) }, NOW), true);
  assert.equal(shouldReviewNewAuthor({ level: 0, createdAt: hoursAgo(23.9) }, NOW), true);
});

test("shouldReviewNewAuthor: Lv.0 但注册超过 24h → 不送审", () => {
  assert.equal(
    shouldReviewNewAuthor({ level: 0, createdAt: new Date(NOW - NEW_ACCOUNT_REVIEW_WINDOW_MS - 1) }, NOW),
    false,
  );
});

test("shouldReviewNewAuthor: 有等级的账号不受窗口限制", () => {
  assert.equal(shouldReviewNewAuthor({ level: 1, createdAt: hoursAgo(0.1) }, NOW), false);
  assert.equal(shouldReviewNewAuthor({ level: 3, createdAt: hoursAgo(0.1) }, NOW), false);
});
