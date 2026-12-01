// Runs on the runner's preinstalled Node with no dependencies, so it uses only node: built-ins.
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONNECTORS_PATH = '/connectors.js';
export const CONNECTORS_TAG = '<script src="/connectors.js"></script>';
export const MISSING_INDEX_MESSAGE = 'The build output has no index.html at its root.';
export const MISSING_CONNECTORS_MESSAGE =
    'The build output has no connectors.js at its root. Keep public/connectors.js and a build that copies public/.';
export const specialFileMessage = (relativePath) => `The build output contains a symbolic link or special file: ${JSON.stringify(relativePath)}`;

const SITE_ORIGIN = 'https://site.invalid';

const isFile = async (filePath) => {
    try {
        return (await lstat(filePath)).isFile();
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
};

// The deploy job holds the deploy role, and a link in the output could make the upload publish whatever it points to.
const listHtmlFiles = async (root, relativeDir = '') => {
    const entries = await readdir(path.join(root, relativeDir), { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            files.push(...(await listHtmlFiles(root, relativePath)));
        } else if (!entry.isFile()) {
            throw new Error(specialFileMessage(relativePath));
        } else if (entry.name.toLowerCase().endsWith('.html')) {
            files.push(relativePath);
        }
    }
    return files.sort();
};

// Workflow commands end at a newline, so a file name could otherwise start a command of its own.
const escapeCommandData = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

const commentRanges = (html) => {
    const ranges = [];
    const pattern = /<!--[\s\S]*?(?:-->|$)/g;
    for (const match of html.matchAll(pattern)) ranges.push([match.index, match.index + match[0].length]);
    return ranges;
};

const isInRanges = (index, ranges) => ranges.some(([start, end]) => index >= start && index < end);

const firstTagOutsideComments = (html, pattern, ranges) => {
    for (const match of html.matchAll(pattern)) {
        if (!isInRanges(match.index, ranges)) return match;
    }
    return null;
};

const scriptSources = (html, ranges) => {
    const sources = [];
    for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
        if (isInRanges(match.index, ranges)) continue;
        const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(match[0]);
        if (src) sources.push((src[1] ?? src[2] ?? src[3]).trim());
    }
    return sources;
};

export const loadsConnectors = (html, relativePath) => {
    const base = `${SITE_ORIGIN}/${relativePath}`;
    return scriptSources(html, commentRanges(html)).some((src) => {
        try {
            const url = new URL(src, base);
            return url.origin === SITE_ORIGIN && url.pathname === CONNECTORS_PATH;
        } catch {
            return false;
        }
    });
};

const insertAt = (html, index, text) => `${html.slice(0, index)}${text}${html.slice(index)}`;

export const addConnectorsTag = (html) => {
    const ranges = commentRanges(html);
    const head = firstTagOutsideComments(html, /<head(?=[\s>/])[^>]*>/gi, ranges);
    if (head) return insertAt(html, head.index + head[0].length, CONNECTORS_TAG);

    // With no <head> tag, the parser opens an implied head for a script found before any body content.
    const opening = firstTagOutsideComments(html, /<html(?=[\s>/])[^>]*>/gi, ranges) ?? firstTagOutsideComments(html, /<!doctype\b[^>]*>/gi, ranges);
    if (opening) return insertAt(html, opening.index + opening[0].length, CONNECTORS_TAG);
    return insertAt(html, html.startsWith('\uFEFF') ? 1 : 0, CONNECTORS_TAG);
};

export const prepareSite = async (root) => {
    const htmlFiles = await listHtmlFiles(root);
    if (!(await isFile(path.join(root, 'index.html')))) throw new Error(MISSING_INDEX_MESSAGE);
    if (!(await isFile(path.join(root, 'connectors.js')))) throw new Error(MISSING_CONNECTORS_MESSAGE);

    const changed = [];
    for (const relativePath of htmlFiles) {
        const filePath = path.join(root, relativePath);
        const html = await readFile(filePath, 'utf8');
        if (loadsConnectors(html, relativePath)) continue;
        await writeFile(filePath, addConnectorsTag(html));
        changed.push(relativePath);
    }
    return changed;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const root = process.argv[2];
    if (!root) {
        console.error('::error::Usage: prepare-site.mjs <build output directory>');
        process.exit(1);
    }
    try {
        for (const relativePath of await prepareSite(root)) console.log(`Added ${CONNECTORS_TAG} to ${JSON.stringify(relativePath)}`);
    } catch (error) {
        console.error(`::error::${escapeCommandData(error.message)}`);
        process.exit(1);
    }
}
