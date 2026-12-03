import { BlobServiceClient } from '@azure/storage-blob';
import { DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';

export function createReports(config) {
  const credential = process.env.AZURE_CLIENT_ID
    ? new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })
    : new DefaultAzureCredential();
  const service = new BlobServiceClient(`https://${config.account}.blob.core.windows.net`, credential);
  return service.getContainerClient(config.container);
}

function metadataText(value) {
  if (!value) return '';
  try { return decodeURIComponent(value); } catch { return ''; }
}

// One survey per top-level folder that holds an index.html. upload-dashboard.js stores
// the dashboard's <title> as URI-encoded blob metadata so the list needs no blob reads.
export async function listSurveys(container) {
  const surveys = [];
  for await (const blob of container.listBlobsFlat({ includeMetadata: true })) {
    const match = /^([^/]+)\/index\.html$/.exec(blob.name);
    if (!match) continue;
    surveys.push({
      slug: match[1],
      title: metadataText(blob.metadata?.title) || match[1].replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()),
      updated: blob.properties.lastModified,
    });
  }
  return surveys.sort((a, b) => b.updated - a.updated);
}
