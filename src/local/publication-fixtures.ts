import { createRequire } from "node:module";
import type { WorkersAiRunInput } from "../integrations/workers-ai/agent.ts";
import type { AiTurn } from "./scripted-ai.ts";

const diagramPrompt = "Render a PNG diagram of how a file moves from sandbox to Resources to chat";
const sheetPrompt = "Set West revenue to 28000 in the connected sheet";
const caption = "A file is created in the sandbox, saved in Resources and linked in chat.";

// This runs in LocalDirRawPort's temporary workspace, outside the project's module tree.
function renderDiagram(): AiTurn {
  const sharp = createRequire(import.meta.url).resolve("sharp");
  const stages = [
    ["Sandbox", "Create the file", "#a7d8ff"],
    ["Resources", "Save a copy", "#88efd2"],
    ["Chat", "Review anytime", "#ffda91"],
  ];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="380" font-family="sans-serif">
    <rect width="1200" height="380" rx="26" fill="#102235"/>
    <text x="54" y="78" font-size="42" font-weight="bold" fill="white">How a file reaches chat</text>
    ${stages.map(([title, detail, color], i) => `
      <g transform="translate(${54 + i * 390} 124)">
        <rect width="312" height="204" rx="20" fill="${color}"/>
        <text x="26" y="49" fill="#254357" font-size="26">0${i + 1}</text>
        <text x="26" y="108" fill="#102235" font-size="39" font-weight="bold">${title}</text>
        <text x="26" y="159" fill="#254357" font-size="29">${detail}</text>
        ${i < 2 ? '<path d="M325 102h50m-17-17 17 17-17 17" fill="none" stroke="white" stroke-width="6"/>' : ""}
      </g>`).join("")}
  </svg>`;
  const script = `
    const sharp = require(process.argv[1]);
    const file = "file-journey.png";
    sharp(Buffer.from(process.argv[2])).png().toFile(file)
      .then(() => sharp(file).raw().toBuffer({ resolveWithObject: true }))
      .then(({ info }) => require("node:assert").deepEqual([info.width, info.height], [1200, 380]));
  `;
  return { toolCalls: [{ name: "exec_command", args: { argv: ["node", "-e", script, sharp, svg] } }] };
}

export function publicationFixture(input: WorkersAiRunInput, prompt: string): AiTurn | undefined {
  const diagram = prompt === diagramPrompt;
  if (!diagram && prompt !== sheetPrompt) return;
  const path = diagram ? "/workspace/file-journey.png" : "/workspace/west-revenue.sheet.json";
  const last = input.messages.at(-1);
  if (last?.role === "user") {
    if (diagram) return renderDiagram();
    const content = JSON.stringify({ version: 1, steps: [{ action: "set", cell: "B2", value: 28000 }] });
    return { toolCalls: [{ name: "fs_write", args: { path, content } }] };
  }
  if (last?.role !== "tool") return;
  const result = JSON.parse(last.content);
  if (result.error || (last.name === "exec_command" && result.exitCode !== 0)) {
    return { text: `Could not deliver the file. ${result.error ?? result.stderr}` };
  }
  if (last.name === "publish_file") {
    const description = diagram ? result.inlineMarkdown : "Review the script before applying it. It sets West revenue in B2 to 28,000.";
    return { text: `${description}\n\n[Download ${result.name}](${result.downloadUrl})` };
  }
  return { toolCalls: [{ name: "publish_file", args: diagram ? { path, evidence: caption } : { path } }] };
}
