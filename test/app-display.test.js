/**
 * Regression tests for desktop application labels and bundled icons.
 *
 * Run: node --test test/app-display.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appDisplay = require("../public/js/app-display");

test("known executable names use friendly labels and local icons", () => {
  assert.equal(appDisplay.getDisplayName("code.exe"), "Visual Studio Code");
  assert.equal(appDisplay.getIconPath("code.exe"), "/app-icons/vscode.png");

  const iconPath = path.join(
    __dirname,
    "..",
    "public",
    appDisplay.getIconPath("code.exe").slice(1),
  );
  assert.equal(fs.readFileSync(iconPath).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});

test("older window-title entries still resolve to the app brand", () => {
  assert.equal(appDisplay.getDisplayName("Untitled - Microsoft Word"), "Microsoft Word");
  assert.equal(appDisplay.getIconPath("Untitled - Microsoft Word"), "/app-icons/word.png");
});

test("every supported app has a bundled icon file", () => {
  const executableNames = [
    "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "code.exe",
    "devenv.exe", "winword.exe", "excel.exe", "powerpnt.exe", "outlook.exe",
    "teams.exe", "slack.exe", "discord.exe", "spotify.exe", "postman.exe",
    "zoom.exe", "notion.exe", "figma.exe", "docker.exe", "telegram.exe", "obs64.exe",
  ];

  for (const appName of executableNames) {
    const iconPath = appDisplay.getIconPath(appName);
    assert.ok(iconPath, `expected a local icon mapping for ${appName}`);
    assert.ok(
      fs.existsSync(path.join(__dirname, "..", "public", iconPath.slice(1))),
      `expected a bundled icon file for ${appName}`,
    );
  }
});

test("unknown executable names remain readable and use the initials fallback", () => {
  assert.equal(appDisplay.getDisplayName("my_tool.exe"), "My Tool");
  assert.equal(appDisplay.getIconPath("my_tool.exe"), null);
});
