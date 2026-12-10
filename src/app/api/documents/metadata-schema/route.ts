import {handleMetadataSchema} from '@/lib/documents/metadata-schema-http';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function GET(request:Request){return handleMetadataSchema(request);}
