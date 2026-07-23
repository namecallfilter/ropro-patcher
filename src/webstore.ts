import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { unzipSync } from "fflate";

export const ROPRO_EXTENSION_ID = "adbacgifemdbhdkfppmeilbgppmhaobf";

const CRX_URL = "https://clients2.google.com/service/update2/crx";
const VERSION_URL = "https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/stable/versions";
const MAX_CRX_SIZE = 64 * 1024 * 1024;
const MAX_HEADER_SIZE = 16 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_UNPACKED_SIZE = 256 * 1024 * 1024;

interface ProtoField {
	data?: Uint8Array;
	number: number;
	wireType: number;
}

interface CrxContents {
	publicKey: Uint8Array;
	zip: Uint8Array;
}

type Fetch = typeof globalThis.fetch;

function readU32(bytes: Uint8Array, offset: number): number {
	if (offset + 4 > bytes.length) throw new Error("Truncated CRX header.");
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function readVarint(bytes: Uint8Array, start: number): [number, number] {
	let value = 0;
	let factor = 1;
	for (let offset = start; offset < bytes.length && offset < start + 10; offset++) {
		const byte = bytes[offset]!;
		value += (byte & 0x7f) * factor;
		if (!Number.isSafeInteger(value)) throw new Error("Oversized CRX protobuf value.");
		if (byte < 0x80) return [value, offset + 1];
		factor *= 128;
	}
	throw new Error("Truncated CRX protobuf value.");
}

function readProto(bytes: Uint8Array): ProtoField[] {
	const fields: ProtoField[] = [];
	let offset = 0;
	while (offset < bytes.length) {
		const [tag, afterTag] = readVarint(bytes, offset);
		const number = Math.floor(tag / 8);
		const wireType = tag % 8;
		offset = afterTag;

		if (number === 0) throw new Error("Invalid CRX protobuf field.");
		if (wireType === 0) {
			[, offset] = readVarint(bytes, offset);
		} else if (wireType === 1) {
			offset += 8;
		} else if (wireType === 2) {
			const [length, dataStart] = readVarint(bytes, offset);
			offset = dataStart + length;
			if (offset > bytes.length) throw new Error("Truncated CRX protobuf field.");
			fields.push({ data: bytes.subarray(dataStart, offset), number, wireType });
			continue;
		} else if (wireType === 5) {
			offset += 4;
		} else {
			throw new Error(`Unsupported CRX protobuf wire type: ${wireType}.`);
		}
		if (offset > bytes.length) throw new Error("Truncated CRX protobuf field.");
		fields.push({ number, wireType });
	}
	return fields;
}

function fieldData(fields: ProtoField[], number: number): Uint8Array[] {
	return fields.filter((field) => field.number === number && field.wireType === 2).map((field) => field.data!);
}

function extensionId(publicKey: Uint8Array): string {
	const alphabet = "abcdefghijklmnop";
	return [...createHash("sha256").update(publicKey).digest().subarray(0, 16)]
		.map((byte) => alphabet[byte >> 4]! + alphabet[byte & 0xf]!)
		.join("");
}

function decodeExtensionId(id: string): Uint8Array {
	if (id.length !== 32 || [...id].some((character) => character < "a" || character > "p")) {
		throw new Error(`Invalid Chrome extension ID: ${id}`);
	}
	return Uint8Array.from({ length: 16 }, (_, index) => {
		const high = id.charCodeAt(index * 2) - 97;
		const low = id.charCodeAt(index * 2 + 1) - 97;
		return (high << 4) | low;
	});
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function verifyProof(
	algorithm: "sha1" | "sha256",
	publicKey: Uint8Array,
	signature: Uint8Array,
	data: Uint8Array,
): void {
	const key = createPublicKey({ key: Buffer.from(publicKey), format: "der", type: "spki" });
	if (!verify(algorithm, data, key, signature)) {
		throw new Error("CRX signature verification failed.");
	}
}

function parseCrx2(bytes: Uint8Array, expectedId: string): CrxContents {
	const publicKeyLength = readU32(bytes, 8);
	const signatureLength = readU32(bytes, 12);
	const zipOffset = 16 + publicKeyLength + signatureLength;
	if (zipOffset > bytes.length) throw new Error("Truncated CRX2 header.");

	const publicKey = bytes.subarray(16, 16 + publicKeyLength);
	const signature = bytes.subarray(16 + publicKeyLength, zipOffset);
	const zip = bytes.subarray(zipOffset);
	if (extensionId(publicKey) !== expectedId) throw new Error("CRX2 extension ID mismatch.");
	verifyProof("sha1", publicKey, signature, zip);
	return { publicKey, zip };
}

function parseCrx3(bytes: Uint8Array, expectedId: string): CrxContents {
	const headerLength = readU32(bytes, 8);
	if (headerLength > MAX_HEADER_SIZE) throw new Error("CRX3 header is too large.");
	const zipOffset = 12 + headerLength;
	if (zipOffset > bytes.length) throw new Error("Truncated CRX3 header.");

	const fields = readProto(bytes.subarray(12, zipOffset));
	const signedData = fieldData(fields, 10_000);
	if (signedData.length !== 1) throw new Error("CRX3 has invalid signed data.");
	const declaredIds = fieldData(readProto(signedData[0]!), 1);
	if (declaredIds.length !== 1 || !equalBytes(declaredIds[0]!, decodeExtensionId(expectedId))) {
		throw new Error("CRX3 extension ID mismatch.");
	}

	const zip = bytes.subarray(zipOffset);
	const signedLength = Buffer.allocUnsafe(4);
	signedLength.writeUInt32LE(signedData[0]!.length);
	const signedPayload = Buffer.concat([Buffer.from("CRX3 SignedData\0"), signedLength, signedData[0]!, zip]);

	let developerKey: Uint8Array | undefined;
	for (const fieldNumber of [2, 3]) {
		for (const encodedProof of fieldData(fields, fieldNumber)) {
			const proof = readProto(encodedProof);
			const keys = fieldData(proof, 1);
			const signatures = fieldData(proof, 2);
			if (keys.length !== 1 || signatures.length !== 1) {
				throw new Error("CRX3 has an invalid signature proof.");
			}
			verifyProof("sha256", keys[0]!, signatures[0]!, signedPayload);
			if (extensionId(keys[0]!) === expectedId) developerKey = keys[0];
		}
	}
	if (developerKey == null) throw new Error("CRX3 developer proof is missing.");
	return { publicKey: developerKey, zip };
}

export function parseCrx(bytes: Uint8Array, expectedId: string): CrxContents {
	decodeExtensionId(expectedId);
	if (bytes.length < 16 || Buffer.from(bytes.subarray(0, 4)).toString() !== "Cr24") {
		throw new Error("Downloaded file is not a CRX package.");
	}
	const version = readU32(bytes, 4);
	let contents: CrxContents;
	if (version === 2) contents = parseCrx2(bytes, expectedId);
	else if (version === 3) contents = parseCrx3(bytes, expectedId);
	else throw new Error(`Unsupported CRX version: ${version}.`);
	if (contents.zip[0] !== 0x50 || contents.zip[1] !== 0x4b) {
		throw new Error("CRX does not contain a ZIP archive.");
	}
	return contents;
}

function validateArchivePath(path: string): void {
	const parts = path.split("/");
	if (
		path.length === 0 ||
		path.startsWith("/") ||
		path.includes("\\") ||
		path.includes("\0") ||
		parts.some(
			(part, index) => part === "." || part === ".." || (part.length === 0 && index !== parts.length - 1),
		) ||
		(path.length > 1 && path[1] === ":")
	) {
		throw new Error(`Unsafe path in extension ZIP: ${path}`);
	}
}

export async function extractCrx(bytes: Uint8Array, expectedId: string, destination: string): Promise<void> {
	const { publicKey, zip } = parseCrx(bytes, expectedId);
	let count = 0;
	let unpackedSize = 0;
	const paths = new Set<string>();
	const entries = unzipSync(zip, {
		filter(entry) {
			validateArchivePath(entry.name);
			const normalized = entry.name.toLowerCase();
			if (paths.has(normalized)) throw new Error(`Duplicate path in extension ZIP: ${entry.name}`);
			paths.add(normalized);
			count++;
			unpackedSize += entry.originalSize;
			if (count > MAX_FILES) throw new Error("Extension ZIP contains too many files.");
			if (unpackedSize > MAX_UNPACKED_SIZE) throw new Error("Extension ZIP is too large.");
			return !entry.name.endsWith("/");
		},
	});

	const manifestBytes = entries["manifest.json"];
	if (manifestBytes == null) throw new Error("Extension ZIP has no root manifest.json.");
	let manifest: Record<string, unknown>;
	try {
		manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as Record<string, unknown>;
	} catch (error) {
		throw new Error(`Extension manifest is invalid: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (manifest == null || typeof manifest !== "object" || Array.isArray(manifest)) {
		throw new Error("Extension manifest is not a JSON object.");
	}
	manifest["key"] = Buffer.from(publicKey).toString("base64");
	entries["manifest.json"] = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);

	await mkdir(destination);
	for (const [path, contents] of Object.entries(entries)) {
		const output = join(destination, ...path.split("/"));
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, contents, { flag: "wx" });
	}
}

async function responseBytes(response: Response): Promise<Uint8Array> {
	const declaredSize = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredSize) && declaredSize > MAX_CRX_SIZE) {
		throw new Error("Chrome Web Store CRX is too large.");
	}
	if (response.body == null) throw new Error("Chrome Web Store returned an empty response.");

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > MAX_CRX_SIZE) {
			await reader.cancel();
			throw new Error("Chrome Web Store CRX is too large.");
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

async function currentChromeVersion(fetcher: Fetch): Promise<string> {
	const url = new URL(VERSION_URL);
	url.searchParams.set("order_by", "version desc");
	url.searchParams.set("page_size", "1");
	const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
	if (!response.ok) throw new Error(`Chrome version lookup failed with HTTP ${response.status}.`);
	const data = (await response.json()) as { versions?: Array<{ version?: unknown }> };
	const version = data.versions?.[0]?.version;
	if (typeof version !== "string") {
		throw new Error("Chrome version service returned an invalid version.");
	}
	const parts = version.split(".");
	if (parts.length < 2 || parts.some((part) => part.length === 0 || [...part].some((c) => c < "0" || c > "9"))) {
		throw new Error("Chrome version service returned an invalid version.");
	}
	return version;
}

export async function downloadWebStoreExtension(
	extensionId: string,
	destination: string,
	fetcher: Fetch = fetch,
): Promise<void> {
	const version = await currentChromeVersion(fetcher);
	const url = new URL(CRX_URL);
	url.searchParams.set("response", "redirect");
	url.searchParams.set("prodversion", version);
	url.searchParams.set("acceptformat", "crx3");
	url.searchParams.set("x", `id=${extensionId}&v=0&uc`);

	const response = await fetcher(url, {
		redirect: "follow",
		signal: AbortSignal.timeout(60_000),
	});
	if (response.status !== 200) {
		throw new Error(`Chrome Web Store download failed with HTTP ${response.status}.`);
	}
	if (response.url.length > 0) {
		const host = new URL(response.url).hostname;
		if (host !== "clients2.google.com" && !host.endsWith(".googleusercontent.com")) {
			throw new Error(`Chrome Web Store redirected to an unexpected host: ${host}`);
		}
	}
	await extractCrx(await responseBytes(response), extensionId, destination);
}
