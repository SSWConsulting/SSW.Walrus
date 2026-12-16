import { BlobServiceClient } from '@azure/storage-blob';
import { DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';

function blobService(config) {
  const credential = process.env.AZURE_CLIENT_ID
    ? new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })
    : new DefaultAzureCredential();
  return new BlobServiceClient(`https://${config.account}.blob.core.windows.net`, credential);
}

export function createReports(config) {
  return blobService(config).getContainerClient(config.container);
}

// The private container holding walrus.db and each week's stored data.
export function createData(config) {
  return blobService(config).getContainerClient(config.dataContainer);
}

function metadataText(value) {
  if (!value) return '';
  try { return unescapeHtml(decodeURIComponent(value)); } catch { return ''; }
}

// The title is copied from the dashboard's HTML, so "Q&A" is stored as "Q&amp;A".
const unescapeHtml = (text) => text.replace(/&(amp|lt|gt|quot|#39|#x27);/g,
  (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"' }[name] ?? "'"));

// One survey per top-level folder that holds an index.html. upload-dashboard.js stores
// the dashboard's <title> as URI-encoded blob metadata so the list needs no blob reads.
// The "Walrus - " that starts every tab title is not part of the survey's name.
export async function listSurveys(container) {
  const surveys = [];
  for await (const blob of container.listBlobsFlat({ includeMetadata: true })) {
    const match = /^([^/]+)\/index\.html$/.exec(blob.name);
    if (!match) continue;
    surveys.push({
      slug: match[1],
      title: metadataText(blob.metadata?.title).replace(/^Walrus - /, '') || match[1].replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()),
      updated: blob.properties.lastModified,
    });
  }
  return surveys.sort((a, b) => b.updated - a.updated);
}
