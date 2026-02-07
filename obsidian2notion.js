require('dotenv').config();

const fs = require('fs/promises');
const path = require('path');
const { Client } = require('@notionhq/client');
const { markdownToBlocks } = require('@tryfabric/martian');

const notion = new Client({ auth: process.env.NOTION_KEY });
const NOTION_PARENT_PAGE_ID = process.env.NOTION_PARENT_PAGE_ID;
const OBSIDIAN_VAULT_PATH = process.env.OBSIDIAN_VAULT_PATH;
const CONCURRENCY = Number(process.env.CONCURRENCY || 5);

const childPageCache = new Map();
const childPagePromiseCache = new Map();

function validateConfig() {
  const missing = [];
  if (!process.env.NOTION_KEY) missing.push('NOTION_KEY');
  if (!NOTION_PARENT_PAGE_ID) missing.push('NOTION_PARENT_PAGE_ID');
  if (!OBSIDIAN_VAULT_PATH) missing.push('OBSIDIAN_VAULT_PATH');

  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missing.join(', ')}`);
  }
}

function normalizeTitle(title) {
  return String(title || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

function extractFrontmatterTitle(markdownContent) {
  const frontmatterMatch = markdownContent.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!frontmatterMatch) return null;

  const titleMatch = frontmatterMatch[1].match(/^title:\s*(.+)$/im);
  if (!titleMatch) return null;

  let title = titleMatch[1].trim();
  if ((title.startsWith('"') && title.endsWith('"')) || (title.startsWith("'") && title.endsWith("'"))) {
    title = title.slice(1, -1);
  }
  return normalizeTitle(title);
}

function extractFirstHeading(markdownContent) {
  const headingMatch = markdownContent.match(/^\s*#\s+(.+?)\s*$/m);
  if (!headingMatch) return null;
  return normalizeTitle(headingMatch[1].replace(/\s+#*$/, ''));
}

function extractPageTitle(markdownContent, filePath) {
  return (
    extractFrontmatterTitle(markdownContent) ||
    extractFirstHeading(markdownContent) ||
    normalizeTitle(path.basename(filePath, '.md'))
  );
}

function replaceLocalAttachmentsWithText(markdownContent) {
  const attachmentRegex = /!\[(.*?)\]\((?!https?:\/\/)(.*?)\)|!\[\[(.*?)(?:\|.*?)?\]\]/g;
  return markdownContent.replace(attachmentRegex, (match, altText, mdPath, wikiPath) => {
    const attachmentPath = mdPath !== undefined ? mdPath : wikiPath;
    const fallbackLabel = attachmentPath ? path.basename(attachmentPath) : 'attachment';
    const label = altText || fallbackLabel;
    return `[Attachment skipped: ${label}${attachmentPath ? ` (${attachmentPath})` : ''}]`;
  });
}

function toPlainTextBlocks(markdownContent) {
  const text = markdownContent.trim();
  if (!text) {
    return [
      {
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: '(Empty note)' } }] },
      },
    ];
  }

  const blocks = [];
  const maxLen = 1800;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    for (let i = 0; i < line.length; i += maxLen) {
      blocks.push({
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: line.slice(i, i + maxLen) } }] },
      });
    }
  }
  return blocks.length > 0 ? blocks : toPlainTextBlocks('(Empty note)');
}

async function callWithRetry(apiCall, retries = 5) {
  let attempt = 0;
  while (attempt < retries) {
    try {
      return await apiCall();
    } catch (error) {
      const retryable =
        error.code === 'conflict_error' ||
        error.code === 'rate_limited' ||
        (error.status && error.status >= 500);

      if (!retryable) throw error;
      attempt += 1;
      if (attempt >= retries) throw error;
      const waitTimeMs = Math.pow(2, attempt) * 1000;
      console.log(`  ... Notion API retry in ${waitTimeMs / 1000}s (${attempt}/${retries - 1})`);
      await new Promise((resolve) => setTimeout(resolve, waitTimeMs));
    }
  }
}

async function findMarkdownFiles(dir) {
  let markdownFiles = [];
  const items = await fs.readdir(dir);
  for (const item of items) {
    const fullPath = path.join(dir, item);
    const stat = await fs.stat(fullPath);
    if (stat.isDirectory()) {
      markdownFiles = markdownFiles.concat(await findMarkdownFiles(fullPath));
    } else if (path.extname(item).toLowerCase() === '.md') {
      markdownFiles.push(fullPath);
    }
  }
  return markdownFiles;
}

async function listChildPages(parentPageId) {
  if (childPageCache.has(parentPageId)) return childPageCache.get(parentPageId);

  const pageMap = new Map();
  let cursor = undefined;

  do {
    const response = await callWithRetry(() =>
      notion.blocks.children.list({
        block_id: parentPageId,
        start_cursor: cursor,
        page_size: 100,
      })
    );

    for (const block of response.results) {
      if (block.type === 'child_page') {
        pageMap.set(block.child_page.title, block.id);
      }
    }
    cursor = response.next_cursor;
  } while (cursor);

  childPageCache.set(parentPageId, pageMap);
  return pageMap;
}

async function getOrCreateChildPage(parentPageId, rawTitle) {
  const title = normalizeTitle(rawTitle);
  const cacheKey = `${parentPageId}::${title}`;
  if (childPagePromiseCache.has(cacheKey)) return childPagePromiseCache.get(cacheKey);

  const promise = (async () => {
    const childPages = await listChildPages(parentPageId);
    const existingId = childPages.get(title);
    if (existingId) return existingId;

    const newPage = await callWithRetry(() =>
      notion.pages.create({
        parent: { page_id: parentPageId },
        properties: { title: [{ type: 'text', text: { content: title } }] },
      })
    );
    childPages.set(title, newPage.id);
    return newPage.id;
  })();

  childPagePromiseCache.set(cacheKey, promise);
  return promise;
}

async function appendChildrenInChunks(pageId, blocks) {
  for (let i = 0; i < blocks.length; i += 100) {
    const chunk = blocks.slice(i, i + 100);
    await callWithRetry(() =>
      notion.blocks.children.append({
        block_id: pageId,
        children: chunk,
      })
    );
  }
}

async function createNotePage(parentPageId, rawTitle, blocks) {
  const title = normalizeTitle(rawTitle);
  const firstChunk = blocks.slice(0, 100);
  const newPage = await callWithRetry(() =>
    notion.pages.create({
      parent: { page_id: parentPageId },
      properties: { title: [{ type: 'text', text: { content: title } }] },
      children: firstChunk,
    })
  );

  if (blocks.length > 100) {
    await appendChildrenInChunks(newPage.id, blocks.slice(100));
  }

  const siblings = await listChildPages(parentPageId);
  siblings.set(title, newPage.id);
  return newPage.id;
}

async function ensureFolderHierarchy(parentPageId, folderParts) {
  let currentParentId = parentPageId;
  for (const folderName of folderParts) {
    currentParentId = await getOrCreateChildPage(currentParentId, folderName);
  }
  return currentParentId;
}

async function processSingleFile(filePath) {
  const relativePath = path.relative(OBSIDIAN_VAULT_PATH, filePath);
  const relativeDir = path.dirname(relativePath);
  const folderParts = relativeDir === '.' ? [] : relativeDir.split(path.sep).filter(Boolean);

  try {
    let markdownContent = await fs.readFile(filePath, 'utf8');
    const pageTitle = extractPageTitle(markdownContent, filePath);
    const destinationPath = folderParts.length > 0 ? `${folderParts.join(' / ')} / ${pageTitle}` : pageTitle;
    console.log(`Processing: ${destinationPath}`);

    markdownContent = replaceLocalAttachmentsWithText(markdownContent);

    const parentPageId = await ensureFolderHierarchy(NOTION_PARENT_PAGE_ID, folderParts);
    const siblings = await listChildPages(parentPageId);
    if (siblings.has(pageTitle)) {
      console.log(`⏭️  Skipping (already exists): ${destinationPath}`);
      return 'skipped';
    }

    let blocks;
    try {
      blocks = markdownToBlocks(markdownContent);
      if (!blocks || blocks.length === 0) blocks = toPlainTextBlocks(markdownContent);
    } catch (error) {
      console.log('  ⚠️  Markdown conversion failed. Falling back to plain text blocks.');
      blocks = toPlainTextBlocks(markdownContent);
    }

    try {
      await createNotePage(parentPageId, pageTitle, blocks);
    } catch (error) {
      if (error.code === 'validation_error') {
        console.log('  ⚠️  Notion validation failed for rich blocks. Falling back to plain text blocks.');
        await createNotePage(parentPageId, pageTitle, toPlainTextBlocks(markdownContent));
      } else {
        throw error;
      }
    }

    console.log(`✅ Synced: ${destinationPath}`);
    return 'created';
  } catch (error) {
    console.error(`❌ ERROR syncing "${relativePath}": ${error.message}`);
    return 'failed';
  }
}

async function run() {
  validateConfig();

  const allFiles = await findMarkdownFiles(OBSIDIAN_VAULT_PATH);
  allFiles.sort((a, b) => a.localeCompare(b));

  if (allFiles.length === 0) {
    console.log('No markdown files found.');
    return;
  }

  console.log(`Found ${allFiles.length} markdown files. Starting sync with concurrency ${CONCURRENCY}.\n`);

  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < allFiles.length; i += CONCURRENCY) {
    const batch = allFiles.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map((filePath) => processSingleFile(filePath)));
    for (const result of results) {
      if (result === 'created') created += 1;
      else if (result === 'skipped') skipped += 1;
      else failed += 1;
    }
  }

  console.log(`\nDone. Created: ${created}, Skipped: ${skipped}, Failed: ${failed}`);
}

run().catch((error) => {
  console.error('A critical error occurred:', error.message);
  process.exit(1);
});
