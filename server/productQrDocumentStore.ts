import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

function configuration() {
  const endpoint = process.env.QR_DOCUMENTS_S3_ENDPOINT?.trim();
  const bucket = process.env.QR_DOCUMENTS_S3_BUCKET?.trim();
  const region = process.env.QR_DOCUMENTS_S3_REGION?.trim();
  const accessKeyId = process.env.QR_DOCUMENTS_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.QR_DOCUMENTS_S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !region || !accessKeyId || !secretAccessKey) {
    throw new Error("Der private QR-Dokumentenspeicher ist noch nicht konfiguriert");
  }
  return { endpoint, bucket, region, accessKeyId, secretAccessKey };
}

let client: S3Client | null = null;
let clientKey = "";
function getClient(config: ReturnType<typeof configuration>): S3Client {
  const key = `${config.endpoint}|${config.region}|${config.accessKeyId}`;
  if (!client || key !== clientKey) {
    client?.destroy();
    client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: process.env.QR_DOCUMENTS_S3_URL_STYLE !== "virtual-host",
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    });
    clientKey = key;
  }
  return client;
}

export { MAX_DOCUMENT_BYTES };

export async function putProductQrDocument(key: string, body: Buffer, contentType: string): Promise<void> {
  const config = configuration();
  await getClient(config).send(new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    Body: body,
    ContentType: contentType,
    ContentLength: body.length,
  }));
}

export async function getProductQrDocument(key: string, range?: string) {
  const config = configuration();
  return getClient(config).send(new GetObjectCommand({ Bucket: config.bucket, Key: key, Range: range }));
}

export async function deleteProductQrDocument(key: string): Promise<void> {
  const config = configuration();
  await getClient(config).send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
}
