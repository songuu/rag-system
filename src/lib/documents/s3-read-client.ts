import {S3Client,type S3ClientConfig} from '@aws-sdk/client-s3';
import type {S3ConnectorConfig} from './s3-connector';

/** Keep observation and object reads on the same explicit, non-discovering SDK configuration. */
export function createS3ReadClient(config:S3ConnectorConfig,requestHandler:NonNullable<S3ClientConfig['requestHandler']>){
  const client=new S3Client({region:config.source.region,credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey,
    ...(config.sessionToken===undefined?{}:{sessionToken:config.sessionToken})},
    // 'auto' can probe IMDS outside our transport, even with explicit credentials.
    defaultsMode:'standard',retryMode:'standard',endpoint:'https://s3.'+config.source.region+'.amazonaws.com',forcePathStyle:false,
    followRegionRedirects:false,useAccelerateEndpoint:false,useDualstackEndpoint:false,useFipsEndpoint:false,maxAttempts:1,
    // No implicit ChecksumMode request or checksum/KMS capability expansion. Raw bytes are hashed locally.
    responseChecksumValidation:'WHEN_REQUIRED',requestHandler});
  return client;
}
