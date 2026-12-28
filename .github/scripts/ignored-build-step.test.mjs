import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const configs = ["apps/board-mcp/vercel.json", "templates/swarm/vercel.json"];

for (const config of configs) {
  test(`${config}: ignore only a provably unaffected deployment`, () => {
    const command = JSON.parse(readFileSync(new URL(`../../${config}`, import.meta.url), "utf8")).ignoreCommand;
    const repo = mkdtempSync(join(tmpdir(), "board-ignore-"));
    try {
      const project = join(repo, "project");
      mkdirSync(project);
      const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Regression Test");
      git("config", "commit.gpgsign", "false");
      const commit = (file, body) => {
        writeFileSync(join(repo, file), body);
        git("add", file);
        git("commit", "-m", "fixture change");
        return git("rev-parse", "HEAD");
      };
      const status = (previous, cwd = project) => {
        const result = spawnSync("sh", ["-c", command], {
          cwd, encoding: "utf8",
          env: { ...process.env, VERCEL_GIT_PREVIOUS_SHA: previous },
        });
        assert.equal(result.error, undefined);
        return result.status;
      };
      const base = commit("project/index.js", "export {};");
      assert.equal(status(""), 1, "first deployment must build");
      assert.equal(status(base), 1, "same SHA must permit an explicit redeploy");
      const docs = commit("README.md", "unrelated");
      assert.equal(status(base), 0, "unrelated changes may skip");
      assert.equal(status("f".repeat(40)), 1, "missing shallow-history commit must build, not error");
      const lock = commit("pnpm-lock.yaml", "lockfileVersion: 9");
      assert.equal(status(docs), 1, "shared lockfile changes must build");
      const manifest = commit("package.json", "{}");
      assert.equal(status(lock), 1, "shared package manifest changes must build");
      const workspace = commit("pnpm-workspace.yaml", "packages: []");
      assert.equal(status(manifest), 1, "workspace changes must build");
      commit("project/index.js", "export const example = true;");
      assert.equal(status(workspace), 1, "project changes must build");
      const shallow = join(repo, "shallow-clone");
      execFileSync("git", ["clone", "--depth", "1", pathToFileURL(repo).href, shallow], { stdio: "pipe" });
      assert.notEqual(spawnSync("git", ["cat-file", "-e", `${base}^{commit}`], { cwd: shallow }).status, 0);
      assert.equal(status(base, join(shallow, "project")), 1, "actual shallow clone must not fail");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
}
