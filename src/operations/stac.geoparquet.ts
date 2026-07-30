import { execFile } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';

import pLimit from 'p-limit';
import type { StacCollection, StacItem } from 'stac-ts';

import { main } from '../bin.ts';
import { logger } from '../log.ts';
import { StacSpider } from '../spider.ts';

const execFileAsync = promisify(execFile);

const CatalogKey = 'catalog';

const spider = new StacSpider();
const streams = new Map<string, WriteStream>();

const targetFolder = process.argv.find(f => f.startsWith('--target='))?.split('=').at(-1) ?? './output-geoparquet/'

async function getOrCreateStream(host: string, key: string, data: string | null = null): Promise<WriteStream> {
  let stream = streams.get(key);
  if (stream == null) {
    await mkdir(targetFolder, { recursive: true });
    const safeKey = key.replace(/[/\\?%*:|"<>]/g, '_');
    const filePath = `${targetFolder}/${safeKey}.geojson`;
    stream = createWriteStream(filePath);
    streams.set(key, stream);
    logger.info({ key, filePath }, 'stream:created');
  }

  if (data) stream.write(data)
  return stream;
}

spider.on('collection', async (collection: StacCollection, url: URL): Promise<boolean> => {
  await getOrCreateStream(url.hostname, collection.id ?? 'unknown');
  await getOrCreateStream(url.hostname, CatalogKey);
  return true;
});

let itemCount = 0;
spider.on('item', async (item: StacItem, url: URL): Promise<void> => {
  // console.log('item', url.href)
  itemCount++;
  if (itemCount % 1000 == 0) logger.info({ url, count: itemCount }, 'progress');
  const collection = await spider.getCollection(item, url);
  const collectionId = collection.id ?? item.collection ?? 'unknown';

  // Ensure item collection field is populated
  if (item.collection == null) item.collection = collectionId;

  // Label item with host
  item.properties['$source'] = url.href

  // Clean up null datetime for STAC GeoParquet compatibility
  if (item.properties.datetime == null) delete item.properties.datetime;

  // Attach collection-level metadata to item properties (omitting huge subtrees like links/assets/extent)
  const omitKeys = new Set([
    'id',
    'type',
    'stac_version',
    'links',
    'assets',
    'extent',
    'item',
    'items',
    'stac_extensions',
    '$source',
  ]);

  for (const [key, value] of Object.entries(collection)) {
    if (omitKeys.has(key)) continue;
    if (key === 'title') {
      item.properties['collection_title'] = value;
    } else if (key === 'description') {
      item.properties['collection_description'] = value;
    } else if (key === 'license') {
      item.properties['collection_license'] = value;
    } else {
      const propKey = key.startsWith('collection_') ? key : `collection_${key}`;
      item.properties[propKey] = value;
    }
  }

  const jsonLine = JSON.stringify(item) + '\n';

  await getOrCreateStream(url.hostname, collectionId, jsonLine);
  await getOrCreateStream(url.hostname, CatalogKey, jsonLine);

});

async function convertToParquet(key: string): Promise<void> {
  const safeKey = key.replace(/[/\\?%*:|"<>]/g, '_');
  const geojsonPath = `${targetFolder}/${safeKey}.geojson`;
  const parquetPath = `${targetFolder}/${safeKey}.parquet`;
  try {
    await execFileAsync('ogr2ogr', ['-f', 'Parquet', parquetPath, geojsonPath]);
    logger.info({ key, parquetPath }, 'geoparquet:converted');
  } catch (err) {
    logger.error({ key, geojsonPath, parquetPath, err: String(err) }, 'geoparquet:convert:failed');
  }
}

spider.on('end', async () => {
  logger.info({ count: streams.size }, 'geoparquet:closing_streams');
  const keys = [...streams.keys()];
  for (const [id, stream] of streams) {
    await new Promise<void>((resolve) => stream.close(() => resolve()));
    logger.info({ id }, 'geoparquet:write:done');
  }

  logger.info({ count: keys.length }, 'geoparquet:converting_to_parquet');
  const limit = pLimit(8);
  await Promise.all(keys.map((key) => limit(() => convertToParquet(key))));
  logger.info({ totalParquetFiles: keys.length }, 'geoparquet:all_converted');
});

void main(spider);
