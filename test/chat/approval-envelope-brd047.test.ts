import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalEnvelopes, type TaskPlan } from "../../src/chat/approval-envelope.ts";
import { assessRisk, parseCommandSegments } from "../../tools/risk.ts";

/**
 * BRD-047 F39：信封路径前缀约束只作用于 isPathLike 的 token（含 / \ .. ~ 形态）——
 * 文件操作族命令的裸相对文件名操作数不受约束：计划 paths=["manifests"] 时
 * `kubectl apply -f secrets.yaml` / `cp secrets.yaml copy.yaml` 的裸名参数仍自动放行
 * （评审 F39）。修复方向：文件操作族（宿主确定性程序白名单）把裸名 token 按
 * workspaceRoot 解析后参与前缀校验；正反两路——workspace 内裸名放行不误伤 +
 * 越界裸名被拒。
 */

function tmp(name: string): string {
	return mkdtempSync(path.join(tmpdir(), `mpb-f39-${name}-`));
}

const riskOf = (command: string) => assessRisk(parseCommandSegments(command));

test("F39 反路：子目录前缀信封下，越界裸名文件操作数必须被拒（kubectl / cp）", () => {
	const ws = tmp("reject");
	mkdirSync(path.join(ws, "manifests"), { recursive: true });
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	// 缺陷形态：计划自身声明的命令携带越界裸名操作数（F37 族键含完整位置序列——候选
	// 与声明同命令即族命中），secrets.yaml 位于工作区根部、声明范围 manifests/ 之外，
	// isPathLike 跳过使其绕过前缀校验自动放行。
	envelopes.register("bot:u:f39a", {
		goal: "应用清单", steps: [],
		expectedCommands: ["kubectl apply -f secrets.yaml"],
		paths: ["manifests"],
	}, ws);
	assert.equal(
		envelopes.allows("bot:u:f39a", "kubectl apply -f secrets.yaml", ws, riskOf("kubectl apply -f secrets.yaml")),
		undefined,
		"kubectl 裸名 -f 操作数越出声明前缀，不得自动放行",
	);
	const envelopesCp = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopesCp.register("bot:u:f39a2", {
		goal: "拷贝清单", steps: [],
		expectedCommands: ["cp secrets.yaml manifests/copy.yaml"],
		paths: ["manifests"],
	}, ws);
	assert.equal(
		envelopesCp.allows("bot:u:f39a2", "cp secrets.yaml manifests/copy.yaml", ws, riskOf("cp secrets.yaml manifests/copy.yaml")),
		undefined,
		"cp 裸名源文件越出声明前缀，不得自动放行（目的地在前缀内也不行）",
	);
	// 前缀内路径形态 token 照常放行（既有语义不受影响）。
	const envelopesOk = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopesOk.register("bot:u:f39a3", {
		goal: "应用清单", steps: [],
		expectedCommands: ["kubectl apply -f manifests/a.yaml"],
		paths: ["manifests"],
	}, ws);
	assert.ok(
		envelopesOk.allows("bot:u:f39a3", "kubectl apply -f manifests/a.yaml", ws, riskOf("kubectl apply -f manifests/a.yaml")),
		"声明路径内的清单照常命中",
	);
	rmSync(ws, { recursive: true, force: true });
});

test("F39 正路：workspace 根前缀信封下，文件操作族裸名照常放行（不误伤）", () => {
	const ws = tmp("allow");
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopes.register("bot:u:f39b", {
		goal: "工作区文件操作", steps: [],
		expectedCommands: ["cp foo.txt bar.txt", "chmod +x run.sh"],
		paths: ["."],
	}, ws);
	assert.ok(
		envelopes.allows("bot:u:f39b", "cp foo.txt bar.txt", ws, riskOf("cp foo.txt bar.txt")),
		"workspace 内裸名 cp 照常放行（F39 收紧不得误伤合法相对路径文件操作）",
	);
	assert.ok(
		envelopes.allows("bot:u:f39b", "chmod +x run.sh", ws, riskOf("chmod +x run.sh")),
		"chmod 首位置参数是 mode 规格（非路径），跳过后文件操作数照常校验放行",
	);
	rmSync(ws, { recursive: true, force: true });
});

test("F39 非文件操作族不检查裸名——npm run build 等位置参数不误伤", () => {
	const ws = tmp("family");
	const envelopes = new ApprovalEnvelopes({ now: () => 1_000_000 });
	envelopes.register("bot:u:f39c", {
		goal: "构建", steps: [],
		expectedCommands: ["npm run build"],
		paths: ["src"],
	}, ws);
	assert.ok(
		envelopes.allows("bot:u:f39c", "npm run build", ws, riskOf("npm run build")),
		"非文件操作族（npm）的裸名位置参数不参与路径校验（行为不变）",
	);
	rmSync(ws, { recursive: true, force: true });
});
