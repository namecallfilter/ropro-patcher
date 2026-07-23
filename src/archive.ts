import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { zipSync, type Zippable } from "fflate";

const ZIP_TIMESTAMP = new Date(1980, 0, 1);

async function listFiles(directory: string): Promise<string[]> {
	const files: string[] = [];
	const entries = await readdir(directory, { withFileTypes: true });

	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await listFiles(path)));
		} else if (entry.isFile()) {
			files.push(path);
		} else {
			throw new Error(`Cannot archive non-file entry: ${path}`);
		}
	}

	return files;
}

export async function writeZip(directory: string, outputFile: string): Promise<void> {
	const archive: Zippable = {};
	for (const file of await listFiles(directory)) {
		const archivePath = relative(directory, file).split(sep).join("/");
		archive[archivePath] = [await readFile(file), { mtime: ZIP_TIMESTAMP }];
	}

	if (!("manifest.json" in archive)) {
		throw new Error("Generated Chromium ZIP does not contain manifest.json at its root.");
	}
	await writeFile(outputFile, zipSync(archive, { level: 9 }));
}
