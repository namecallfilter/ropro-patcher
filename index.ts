import { resolve } from "node:path";
import { command, flag, option, optional, run, string } from "cmd-ts";
import { patchRoPro, type PatchTarget } from "./src/patcher.ts";

interface CliArguments {
	force: boolean;
	output?: string;
	zip: boolean;
}

export function resolveAction(args: CliArguments): {
	force: boolean;
	target: PatchTarget;
} {
	const kind = args.zip ? "zip" : "unpacked";
	return {
		force: args.force,
		target: {
			kind,
			path: resolve(args.output ?? (kind === "zip" ? "dist/ropro.zip" : "dist/ropro")),
		},
	};
}

const cli = command({
	name: "ropro-patcher",
	description: "Download and patch RoPro for Chromium",
	args: {
		zip: flag({
			long: "zip",
			short: "z",
			description: "write a ZIP instead of an unpacked directory",
		}),
		output: option({
			long: "output",
			short: "o",
			type: optional(string),
			description: "exact output path",
		}),
		force: flag({
			long: "force",
			short: "f",
			description: "replace an existing output",
		}),
	},
	async handler(args) {
		const action = resolveAction(args);
		const result = await patchRoPro(action);

		console.log(
			`${result.status === "patched" ? "Downloaded and patched" : "Downloaded already-patched"} RoPro ${result.extensionVersion}.`,
		);
		console.log(`${result.format === "zip" ? "ZIP" : "Unpacked"}: ${result.artifactPath}`);
		console.log(`${result.serviceWorker}: ${result.operationName} now resolves to pro_tier`);
	},
});

async function main(args = Bun.argv.slice(2)): Promise<void> {
	await run(cli, args);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? `Error: ${error.message}` : error);
		process.exitCode = 1;
	});
}
