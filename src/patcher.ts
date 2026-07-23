import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { writeZip } from "./archive.ts";
import { patchServiceWorker, type TransformResult } from "./transform.ts";
import { downloadWebStoreExtension, ROPRO_EXTENSION_ID } from "./webstore.ts";

export type PatchTarget = {
	kind: "unpacked" | "zip";
	path: string;
};

export interface PatchExtensionOptions {
	sourceDir: string;
	target: PatchTarget;
	force?: boolean;
}

export interface PatchRoProOptions {
	target: PatchTarget;
	force?: boolean;
}

export interface PatchExtensionResult extends Omit<TransformResult, "code"> {
	artifactPath: string;
	extensionVersion: string;
	format: PatchTarget["kind"];
	serviceWorker: string;
}

interface ExtensionManifest {
	update_url?: unknown;
	version?: unknown;
	background?: {
		service_worker?: unknown;
	};
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

async function assertOutputAvailable(path: string, force: boolean): Promise<void> {
	if ((await exists(path)) && !force) {
		throw new Error(`Output already exists: ${path}. Pass --force to replace it.`);
	}
}

function isAccessError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EPERM" || code === "EACCES";
}

async function renameWithRetry(from: string, to: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(from, to);
			return;
		} catch (error) {
			if (!isAccessError(error) || attempt === 4) {
				throw error;
			}
			await Bun.sleep(25 * 2 ** attempt);
		}
	}
}

async function mirrorDirectory(source: string, target: string): Promise<void> {
	await mkdir(target, { recursive: true });
	const sourceEntries = await readdir(source, { withFileTypes: true });
	const targetEntries = new Map((await readdir(target, { withFileTypes: true })).map((entry) => [entry.name, entry]));

	for (const entry of sourceEntries) {
		const sourcePath = join(source, entry.name);
		const targetPath = join(target, entry.name);
		const existing = targetEntries.get(entry.name);
		targetEntries.delete(entry.name);

		if (entry.isDirectory()) {
			if (existing != null && !existing.isDirectory()) {
				await rm(targetPath, { recursive: true, force: true });
			}
			await mirrorDirectory(sourcePath, targetPath);
		} else if (entry.isFile()) {
			if (existing != null && !existing.isFile()) {
				await rm(targetPath, { recursive: true, force: true });
			}
			await copyFile(sourcePath, targetPath);
		} else {
			throw new Error(`Cannot publish non-file entry: ${sourcePath}`);
		}
	}

	await Promise.all([...targetEntries].map(([name]) => rm(join(target, name), { recursive: true, force: true })));
}

function isWithin(parent: string, child: string): boolean {
	const pathFromParent = relative(parent, child);
	return pathFromParent !== "" && !pathFromParent.startsWith("..") && !isAbsolute(pathFromParent);
}

function resolveManifestFile(sourceDir: string, manifestPath: string): string {
	const resolved = resolve(sourceDir, manifestPath);
	if (!isWithin(sourceDir, resolved)) {
		throw new Error(`Manifest service worker path escapes the extension directory: ${manifestPath}`);
	}
	return resolved;
}

function validateOutputPath(sourceDir: string, outputDir: string): void {
	if (sourceDir === outputDir) {
		throw new Error("Source and output directories must be different.");
	}
	if (isWithin(sourceDir, outputDir)) {
		throw new Error("The output directory cannot be inside the source extension directory.");
	}
	if (isWithin(outputDir, sourceDir)) {
		throw new Error("The output path cannot contain the source extension directory.");
	}
	if (parse(outputDir).root === outputDir || outputDir === resolve(process.cwd())) {
		throw new Error(`Refusing to use broad output directory: ${outputDir}`);
	}
}

export async function patchExtension({
	sourceDir: sourceInput,
	target,
	force = false,
}: PatchExtensionOptions): Promise<PatchExtensionResult> {
	const sourceDir = resolve(sourceInput);
	const artifactPath = resolve(target.path);
	validateOutputPath(sourceDir, artifactPath);

	const sourceStat = await lstat(sourceDir).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (sourceStat == null || !sourceStat.isDirectory()) {
		throw new Error(`Source extension directory does not exist: ${sourceDir}`);
	}
	await assertOutputAvailable(artifactPath, force);

	const manifestFile = join(sourceDir, "manifest.json");
	let manifest: ExtensionManifest;
	try {
		manifest = JSON.parse(await readFile(manifestFile, "utf8")) as ExtensionManifest;
	} catch (error) {
		throw new Error(
			`Cannot read extension manifest ${manifestFile}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const serviceWorker = manifest.background?.service_worker;
	if (typeof serviceWorker !== "string" || serviceWorker.length === 0) {
		throw new Error("manifest.json does not declare background.service_worker.");
	}
	if (typeof manifest.version !== "string" || manifest.version.length === 0) {
		throw new Error("manifest.json does not contain a valid extension version.");
	}

	const sourceWorker = resolveManifestFile(sourceDir, serviceWorker);
	const originalCode = await readFile(sourceWorker, "utf8");
	const transformed = patchServiceWorker(originalCode, serviceWorker);

	const outputParent = dirname(artifactPath);
	await mkdir(outputParent, { recursive: true });
	const stagingRoot = await mkdtemp(join(outputParent, ".ropro-patcher-"));
	const stagedExtension = join(stagingRoot, "extension");
	const stagedArtifact = target.kind === "unpacked" ? stagedExtension : join(stagingRoot, "ropro.zip");
	const previousOutput = join(stagingRoot, "previous-output");
	let preserveStaging = false;
	try {
		await cp(sourceDir, stagedExtension, { recursive: true, errorOnExist: true });
		await rm(join(stagedExtension, "_metadata"), { recursive: true, force: true });
		delete manifest.update_url;
		await writeFile(join(stagedExtension, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
		const stagedWorker = resolveManifestFile(stagedExtension, serviceWorker);
		await writeFile(stagedWorker, transformed.code, "utf8");

		const stagedCode = await readFile(stagedWorker, "utf8");
		const verification = patchServiceWorker(stagedCode, serviceWorker);
		if (verification.status !== "already-patched" || verification.code !== stagedCode) {
			throw new Error(`Staged extension verification failed for ${serviceWorker}.`);
		}
		if (target.kind === "zip") await writeZip(stagedExtension, stagedArtifact);

		const replacingOutput = await exists(artifactPath);
		let publishedInPlace = false;
		if (replacingOutput) {
			try {
				await renameWithRetry(artifactPath, previousOutput);
			} catch (error) {
				if (target.kind !== "unpacked" || !isAccessError(error) || !(await lstat(artifactPath)).isDirectory()) {
					throw error;
				}

				await cp(artifactPath, previousOutput, { recursive: true, errorOnExist: true });
				try {
					await mirrorDirectory(stagedArtifact, artifactPath);
					publishedInPlace = true;
				} catch (publishError) {
					try {
						await mirrorDirectory(previousOutput, artifactPath);
					} catch (restoreError) {
						preserveStaging = true;
						throw new Error(
							`Publishing failed and the previous output could not be restored. Its backup remains at ${previousOutput}.`,
							{ cause: restoreError },
						);
					}
					throw publishError;
				}
			}
		}
		if (!publishedInPlace) {
			try {
				await renameWithRetry(stagedArtifact, artifactPath);
			} catch (error) {
				if (replacingOutput && !(await exists(artifactPath)) && (await exists(previousOutput))) {
					try {
						await renameWithRetry(previousOutput, artifactPath);
					} catch (restoreError) {
						preserveStaging = true;
						throw new Error(
							`Publishing failed and the previous output could not be restored. It remains at ${previousOutput}.`,
							{ cause: restoreError },
						);
					}
				}
				throw error;
			}
		}
	} finally {
		if (!preserveStaging) {
			await rm(stagingRoot, { recursive: true, force: true });
		}
	}

	return {
		artifactPath,
		extensionVersion: manifest.version,
		format: target.kind,
		operationName: transformed.operationName,
		serviceWorker,
		status: transformed.status,
	};
}

export async function patchRoPro(options: PatchRoProOptions): Promise<PatchExtensionResult> {
	const artifactPath = resolve(options.target.path);
	await assertOutputAvailable(artifactPath, options.force ?? false);
	const downloadRoot = await mkdtemp(join(tmpdir(), "ropro-patcher-download-"));
	try {
		const sourceDir = join(downloadRoot, "extension");
		await downloadWebStoreExtension(ROPRO_EXTENSION_ID, sourceDir);
		return await patchExtension({ ...options, sourceDir });
	} finally {
		await rm(downloadRoot, { recursive: true, force: true });
	}
}
