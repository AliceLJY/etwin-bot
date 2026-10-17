import { describe, expect, test } from "bun:test";
import {
  buildCodexImageWorkerPrompt,
  buildImagePrompt,
  resolveGeminiImageRuntime,
  resolveImageProvider,
  resolveGrokImageRuntime,
  resolveImageTimeoutMs,
} from "./image-generation.js";

describe("buildImagePrompt", () => {
  test("uses photorealistic Chinese portrait constraints for Codex self-portrait revisions", () => {
    const prompt = buildImagePrompt("画一个自画像，我想要帅哥，中国人，真实感，不要大叔，不要动漫", {
      ETWIN_DISPLAY_NAME: "Codex Twin",
      ETWIN_PERSONA: "codex",
    });

    expect(prompt).toContain("Codex Twin");
    expect(prompt).toContain("Photorealistic handsome Chinese man");
    expect(prompt).toContain("Chinese / East Asian facial features");
    expect(prompt).toContain("realistic cinematic photograph");
    expect(prompt).toContain("Avoid: anime, manga, illustration, digital painting, CGI, 3D render");
    expect(prompt).toContain("mature uncle");
  });

  test("uses the configured companion name for CC self-portrait requests", () => {
    const prompt = buildImagePrompt("你能画个自画像么？", { ETWIN_DISPLAY_NAME: "CC Twin", ETWIN_PERSONA: "cc" });

    expect(prompt).toContain("CC Twin");
    expect(prompt).not.toContain("Codex Twin");
  });
});

describe("resolveImageProvider", () => {
  test("defaults to Grok image generation", () => {
    expect(resolveImageProvider({})).toBe("grok");
    expect(resolveImageProvider({ ETWIN_IMAGE_MODEL: "gemini-3-pro" })).toBe("grok");
    expect(resolveImageProvider({ ETWIN_IMAGE_PROVIDER: "bogus" })).toBe("grok");
  });

  test("uses Gemini or Codex only when explicitly selected", () => {
    expect(resolveImageProvider({ ETWIN_IMAGE_PROVIDER: "gemini" })).toBe("gemini");
    expect(resolveImageProvider({ ETWIN_IMAGE_PROVIDER: "codex-native" })).toBe("codex-native");
  });
});

describe("resolveGrokImageRuntime", () => {
  test("derives the script path from home and falls back to 1:1", () => {
    expect(resolveGrokImageRuntime({}, "/tmp/example-home")).toEqual({
      cliPath: "/tmp/example-home/scripts/grok-image-gen.sh",
      aspect: "1:1",
    });
    expect(resolveGrokImageRuntime({ ETWIN_IMAGE_ASPECT: "3:4" }, "/tmp/h").aspect).toBe("1:1");
    expect(resolveGrokImageRuntime({ ETWIN_IMAGE_ASPECT: "2:3" }, "/tmp/h").aspect).toBe("2:3");
  });
});

describe("resolveGeminiImageRuntime", () => {
  test("derives portable defaults from the current home directory", () => {
    expect(resolveGeminiImageRuntime({}, "/tmp/example-home")).toEqual({
      cwd: "/tmp/example-home/content-publisher",
      cliPath: "/tmp/example-home/content-publisher/scripts/gemini-web-image/gemini-web-image.ts",
    });
  });

  test("supports an explicit publisher directory and absolute CLI", () => {
    expect(resolveGeminiImageRuntime({
      ETWIN_CONTENT_PUBLISHER_DIR: "/srv/publisher",
      ETWIN_IMAGE_CLI: "/opt/bin/image.ts",
    }, "/ignored")).toEqual({
      cwd: "/srv/publisher",
      cliPath: "/opt/bin/image.ts",
    });
  });
});

describe("resolveImageTimeoutMs", () => {
  test("uses a longer default for native image generation", () => {
    expect(resolveImageTimeoutMs({})).toBe(600000);
  });
});

describe("buildCodexImageWorkerPrompt", () => {
  test("forces built-in image_gen and blocks Gemini", () => {
    const prompt = buildCodexImageWorkerPrompt("画一个真实中国人头像", "/tmp/out.png");

    expect(prompt).toContain("built-in Codex image_gen");
    expect(prompt).toContain("Do not use Gemini");
    expect(prompt).toContain("/tmp/out.png");
    expect(prompt).toContain("SUCCESS: path=/tmp/out.png");
  });
});
