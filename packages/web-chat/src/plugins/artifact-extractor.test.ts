import assert from "node:assert/strict";
import test from "node:test";
import type { ChatMessage } from "../api";
import {
  extractArtifactsFromMessage,
  hasLocalPathPrefix,
  isLikelyLocalFilePath,
  LOCAL_PATH_PREFIXES,
  normalizeArtifactPath,
} from "./artifact-extractor";

function makeMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "msg_test",
    segmentId: "seg_001",
    role: "assistant",
    content: "",
    createdAt: "2026-12-18T00:00:00.000Z",
    estimatedTokens: 0,
    ...overrides,
  };
}

test("LOCAL_PATH_PREFIXES & hasLocalPathPrefix cover Linux, macOS, home, and Windows paths", () => {
  for (const prefix of [
    "~/",
    "/Users/",
    "/home/",
    "/run/media/",
    "/mnt/",
    "/media/",
    "/opt/",
    "/srv/",
    "/root/",
    "/data/",
    "/tmp/",
    "/private/tmp/",
    "/var/",
  ]) {
    assert.ok(LOCAL_PATH_PREFIXES.includes(prefix as (typeof LOCAL_PATH_PREFIXES)[number]));
    assert.equal(hasLocalPathPrefix(`${prefix}subdir/item`), true, `expected prefix match for ${prefix}`);
  }

  // Directories / unknown extensions still match hasLocalPathPrefix
  assert.equal(hasLocalPathPrefix("/home/martin/AI/EnzymeAgent/.tmp/m4-closeout.B34yHF2o"), true);
  assert.equal(hasLocalPathPrefix("C:\\Users\\martin\\project"), true);
  assert.equal(hasLocalPathPrefix("D:/work/folder"), true);
  // Percent-encoded Windows drive separator and Unix prefix
  assert.equal(hasLocalPathPrefix("C:%5CUsers%5Cu%5Cfoo.md:20"), true);
  assert.equal(hasLocalPathPrefix("/%68ome/u/x.md:32"), true);

  // Non-local paths & URLs must NOT match (whitelist not expanded)
  assert.equal(hasLocalPathPrefix("/%75nknown/route/a.md"), false);
  assert.equal(hasLocalPathPrefix("/%2Fhome/u/a.md"), false);
  assert.equal(hasLocalPathPrefix("%68ttps://example.org/home/u/a.md"), false);
  assert.equal(hasLocalPathPrefix("https://example.org/home/u/a.md"), false);
  assert.equal(hasLocalPathPrefix("http://127.0.0.1:3789/home/u/a.md"), false);
  assert.equal(hasLocalPathPrefix("//example.org/home/u/a.md"), false);
  assert.equal(hasLocalPathPrefix("//home/u/a.md"), false);
  assert.equal(hasLocalPathPrefix("mailto:user@example.com"), false);
  assert.equal(hasLocalPathPrefix("/unknown/route"), false);
  assert.equal(hasLocalPathPrefix("/api/uploads/foo.png"), false);
  assert.equal(hasLocalPathPrefix("C://not-windows.md"), false);
  assert.equal(hasLocalPathPrefix(""), false);
  assert.equal(hasLocalPathPrefix("/home/u/a.md\n/home/u/b.md"), false);
});

test("isLikelyLocalFilePath recognizes Linux/macOS/Windows paths with :line and #L anchors", () => {
  // Positive cases
  assert.equal(isLikelyLocalFilePath("/home/martin/AI/EnzymeAgent/ROADMAP.md:32"), true);
  assert.equal(isLikelyLocalFilePath("/home/u/file.py:155:4"), true);
  assert.equal(isLikelyLocalFilePath("/home/u/file.ts#L10-L20"), true);
  assert.equal(isLikelyLocalFilePath("/home/u/file.ts#l5"), true);
  assert.equal(isLikelyLocalFilePath("/run/media/u/disk/data.csv"), true);
  assert.equal(isLikelyLocalFilePath("/run/media/u/WD%20HDD/data.csv:8"), true);
  assert.equal(isLikelyLocalFilePath("/mnt/storage/result.json"), true);
  assert.equal(isLikelyLocalFilePath("/media/usb/chart.png"), true);
  assert.equal(isLikelyLocalFilePath("/opt/app/config.yaml:12"), true);
  assert.equal(isLikelyLocalFilePath("/srv/site/index.html"), true);
  assert.equal(isLikelyLocalFilePath("/root/deploy.sh"), true);
  assert.equal(isLikelyLocalFilePath("/data/metrics.tsv"), true);
  assert.equal(isLikelyLocalFilePath("/tmp/output.txt"), true);
  assert.equal(isLikelyLocalFilePath("/private/tmp/output.txt"), true);
  assert.equal(isLikelyLocalFilePath("/var/log/app.log:99"), true);
  assert.equal(isLikelyLocalFilePath("/Users/martin/doc.md:10"), true);
  assert.equal(isLikelyLocalFilePath("~/notes/plan.md#L1-L4"), true);
  assert.equal(isLikelyLocalFilePath("C:\\Users\\martin\\doc.md:10"), true);
  assert.equal(isLikelyLocalFilePath("C:%5CUsers%5Cu%5Cfoo.md:20"), true);
  assert.equal(isLikelyLocalFilePath("/%68ome/u/x.md:32"), true);
  assert.equal(isLikelyLocalFilePath("D:/work/report.pdf#L2"), true);
  assert.equal(isLikelyLocalFilePath("file:///home/u/ROADMAP.md"), true);
  assert.equal(isLikelyLocalFilePath("file:///home/u/f%252Fb.md"), true);
  assert.equal(isLikelyLocalFilePath("/api/uploads/1700000000_abcd_report.pdf"), true);
  // Malformed percent encoding should not throw
  assert.equal(isLikelyLocalFilePath("/home/u/100%_done.md:4"), true);

  // Negative cases
  assert.equal(isLikelyLocalFilePath("/home/u/.tmp/m4-closeout.B34yHF2o"), false);
  assert.equal(isLikelyLocalFilePath("/home/u/folder"), false);
  assert.equal(isLikelyLocalFilePath("/unknown/route"), false);
  assert.equal(isLikelyLocalFilePath("/unknown/route/file.md"), false);
  assert.equal(isLikelyLocalFilePath("https://example.org/home/u/a.md"), false);
  assert.equal(isLikelyLocalFilePath("http://127.0.0.1:3789/home/u/a.md:32"), false);
  assert.equal(isLikelyLocalFilePath("//example.org/a.md"), false);
  assert.equal(isLikelyLocalFilePath("//home/u/a.md"), false);
  assert.equal(isLikelyLocalFilePath("/api/artifacts/raw?path=%2Fhome%2Fu%2Fa.md"), false);
  assert.equal(isLikelyLocalFilePath("/api/artifacts/raw-other"), false);
  assert.equal(isLikelyLocalFilePath("relative/ROADMAP.md"), false);
  assert.equal(isLikelyLocalFilePath("./ROADMAP.md"), false);
  assert.equal(isLikelyLocalFilePath(`/home/u/${"a".repeat(1030)}.md`), false);
});

test("normalizeArtifactPath strips line anchors, unwraps file://, and decodes %20 safely", () => {
  assert.equal(
    normalizeArtifactPath("/home/martin/AI/EnzymeAgent/ROADMAP.md:32"),
    "/home/martin/AI/EnzymeAgent/ROADMAP.md",
  );
  assert.equal(normalizeArtifactPath("/home/u/file.py:155:4"), "/home/u/file.py");
  assert.equal(normalizeArtifactPath("/home/u/file.ts#L10-L20"), "/home/u/file.ts");
  assert.equal(normalizeArtifactPath("file:///home/u/ROADMAP.md"), "/home/u/ROADMAP.md");
  assert.equal(
    normalizeArtifactPath("file:///home/u/my%20folder/ROADMAP.md:12"),
    "/home/u/my folder/ROADMAP.md",
  );
  assert.equal(
    normalizeArtifactPath("file:///C:/Users/martin/doc.md#L10"),
    "C:/Users/martin/doc.md",
  );
  assert.equal(
    normalizeArtifactPath("/run/media/u/WD%20HDD/data.csv:8"),
    "/run/media/u/WD HDD/data.csv",
  );
  // Idempotent on decoded result (no double-decode breakage)
  const decodedOnce = normalizeArtifactPath("/run/media/u/WD%20HDD/data.csv:8");
  assert.equal(normalizeArtifactPath(decodedOnce), "/run/media/u/WD HDD/data.csv");

  // Malformed percent encoding never throws
  assert.equal(normalizeArtifactPath("/home/u/100%_report.md:5"), "/home/u/100%_report.md");
  assert.equal(normalizeArtifactPath("file:///home/u/100%_report.md"), "/home/u/100%_report.md");

  // Wrapping quotes/punctuation stripped cleanly
  assert.equal(normalizeArtifactPath("`/home/u/a.md:10`."), "/home/u/a.md");

  // Single-decode semantics for percent-encoded filenames and Markdown-encoded prefixes
  assert.equal(normalizeArtifactPath("file:///home/u/f%252Fb.md"), "/home/u/f%2Fb.md");
  assert.equal(normalizeArtifactPath("file:///home/u/f%2520b.md"), "/home/u/f%20b.md");
  assert.equal(normalizeArtifactPath("/home/u/my%20doc.md:12"), "/home/u/my doc.md");
  assert.equal(normalizeArtifactPath("C:%5CUsers%5Cu%5Cfoo.md:20"), "C:\\Users\\u\\foo.md");
  assert.equal(normalizeArtifactPath("/%68ome/u/x.md:32"), "/home/u/x.md");
  // Unknown encoded prefix stays untouched (whitelist not expanded)
  assert.equal(normalizeArtifactPath("/%75nknown/route/a.md"), "/%75nknown/route/a.md");
});

test("extractArtifactsFromMessage extracts Linux paths from markdown, prose, and tool steps without false URL positives", () => {
  const msg = makeMessage({
    content: [
      "查看 [Phase 2 路线图](/home/martin/AI/EnzymeAgent/ROADMAP.md:32) 和 [外链](https://example.org/home/u/a.md)。",
      "裸路径 /run/media/u/WD%20HDD/data.csv:10 以及代码行 `/home/u/file.py:155:4`。",
      "忽略外部链接 https://example.org/data/remote.csv 和协议相对 //example.org/home/u/b.md 以及 relative/home/u/c.md。",
      "忽略无扩展名目录 /home/u/.tmp/m4-closeout.B34yHF2o。",
    ].join("\n"),
    meta: {
      steps: [
        {
          id: "s1",
          kind: "tool",
          title: "read_file",
          state: "done",
          detail: "/opt/app/config.yaml:4 https://example.org/opt/remote.yaml",
          outputPreview: "saved /data/result.json and /tmp/scratch.txt and /home/u/.system_generated/log.txt",
        },
      ],
    },
  });

  const withSteps = extractArtifactsFromMessage(msg);
  const paths = withSteps.map((a) => a.path);

  assert.deepEqual(paths, [
    "/home/martin/AI/EnzymeAgent/ROADMAP.md",
    "/run/media/u/WD HDD/data.csv",
    "/home/u/file.py",
    "/opt/app/config.yaml",
    "/data/result.json",
  ]);
  assert.equal(withSteps[0].source, "markdown-link");
  assert.equal(withSteps[0].label, "Phase 2 路线图");
  assert.equal(withSteps[3].source, "tool-step");

  const withoutSteps = extractArtifactsFromMessage(msg, { includeToolSteps: false });
  assert.deepEqual(
    withoutSteps.map((a) => a.path),
    [
      "/home/martin/AI/EnzymeAgent/ROADMAP.md",
      "/run/media/u/WD HDD/data.csv",
      "/home/u/file.py",
    ],
  );
});
