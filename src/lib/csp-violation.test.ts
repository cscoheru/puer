/**
 * CSP 上报解析的回归用例。
 *
 * 关键背景：浏览器两种格式的字段名不同（连字符 vs camelCase）。2026-12-03
 * 审查发现只解析了旧格式，Reporting API 的详情整段丢失 —— 这里两种都钉住。
 *
 * Run: npm run test:unit
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectCspViolations,
  isSameOriginDocument,
  normalizeCspViolation,
} from "./csp-violation.ts";

test("collectCspViolations: 旧格式（连字符键）", () => {
  const [v] = collectCspViolations({
    "csp-report": {
      "document-uri": "https://puer.im/forum",
      "blocked-uri": "inline",
      "effective-directive": "script-src-elem",
      "script-sample": "<img src=x onerror=alert(1)>",
      "source-file": "https://puer.im/forum",
      "line-number": 42,
    },
  });
  assert.equal(v?.directive, "script-src-elem");
  assert.equal(v?.blockedUri, "inline");
  assert.equal(v?.documentUri, "https://puer.im/forum");
  assert.equal(v?.sample, "<img src=x onerror=alert(1)>");
  assert.equal(v?.sourceFile, "https://puer.im/forum");
  assert.equal(v?.lineNumber, 42);
});

test("collectCspViolations: Reporting API（camelCase 键）", () => {
  const [v] = collectCspViolations([
    {
      type: "csp-violation",
      body: {
        documentURL: "https://puer.im/forum",
        blockedURL: "inline",
        effectiveDirective: "script-src-elem",
        sample: "<script>alert(1)</script>",
        sourceFile: "https://puer.im/forum",
        lineNumber: 7,
        disposition: "report",
      },
    },
  ]);
  assert.equal(v?.directive, "script-src-elem");
  assert.equal(v?.documentUri, "https://puer.im/forum");
  assert.equal(v?.blockedUri, "inline");
  assert.equal(v?.sample, "<script>alert(1)</script>");
  assert.equal(v?.sourceFile, "https://puer.im/forum");
  assert.equal(v?.lineNumber, 7);
  assert.equal(v?.disposition, "report");
});

test("collectCspViolations: 忽略非违规条目并限制条数", () => {
  assert.deepEqual(collectCspViolations([{ type: "other", body: {} }]), []);
  const many = Array.from({ length: 50 }, (_, i) => ({
    type: "csp-violation",
    body: { documentURL: "https://puer.im/x", effectiveDirective: `img-src-${i}` },
  }));
  assert.equal(collectCspViolations(many).length, 10);
});

test("normalizeCspViolation: 形状不对返回 null", () => {
  assert.equal(normalizeCspViolation(null), null);
  assert.equal(normalizeCspViolation([]), null);
  assert.equal(normalizeCspViolation({}), null);
  assert.equal(normalizeCspViolation({ type: "csp-violation" }), null);
});

test("normalizeCspViolation: 字段截断到上限", () => {
  const v = normalizeCspViolation({
    "document-uri": "https://puer.im/" + "a".repeat(500),
    "effective-directive": "script-src",
  });
  assert.equal(v?.documentUri?.length, 300);
});

test("isSameOriginDocument: 只认本站 origin", () => {
  assert.equal(isSameOriginDocument("https://puer.im/forum", ["https://puer.im"]), true);
  assert.equal(isSameOriginDocument("https://www.puer.im/x", ["https://puer.im", "https://www.puer.im"]), true);
  assert.equal(isSameOriginDocument("https://evil.example/x", ["https://puer.im"]), false);
  assert.equal(isSameOriginDocument("not a url", ["https://puer.im"]), false);
  assert.equal(isSameOriginDocument(undefined, ["https://puer.im"]), false);
});
