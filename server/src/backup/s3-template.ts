/** The folder backups are in, in the bucket: the role may add to and list nothing else. */
export const S3_FOLDER = 'looselyplanned/';

export const S3_TEMPLATE_FILE_NAME = 'looselyplanned-backups-s3.yaml';

/**
 * The CloudFormation template that sets AWS up for this server's backup copies: a private
 * bucket, a role that may add backups to it and list them, and IAM Roles Anywhere trusting
 * `authority`, the one that issued this server's certificate. It holds no secret.
 *
 * The role can't read, replace, delete or expire a backup (S3 takes its uploads only as new
 * objects, `s3:if-none-match`), so someone with this server's files can't take the copies away. The bucket has no
 * name of its own (AWS makes one up) and outlives the stack.
 *
 * Making it again with a new certificate changes only the trust anchor's certificate: updating
 * the stack keeps the bucket and the ARNs.
 */
export function s3Template(authority: string, keptHere: number): string {
  const certificate = authority
    .trim()
    .split('\n')
    .map((line) => `            ${line}`)
    .join('\n');
  return `AWSTemplateFormatVersion: '2010-09-09'
Description: The S3 bucket Loosely Planned copies its encrypted backups to, and the role it signs in as (IAM Roles Anywhere).

Parameters:
  KeepDays:
    Type: Number
    Default: 0
    MinValue: 0
    MaxValue: 3650
    Description: >-
      Delete a backup from the bucket after this many days. 0 keeps every backup. AWS keeps a
      deleted one as an old version for 90 more days, and charges for it. The server
      keeps its own for ${keptHere} days: give more than that, or it copies the deleted ones again.

Conditions:
  DeletesOldBackups: !Not [!Equals [!Ref KeepDays, 0]]

Resources:
  BackupBucket:
    Type: AWS::S3::Bucket
    DeletionPolicy: Retain
    UpdateReplacePolicy: Retain
    Properties:
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
      OwnershipControls:
        Rules:
          - ObjectOwnership: BucketOwnerEnforced
      BucketEncryption:
        ServerSideEncryptionConfiguration:
          - ServerSideEncryptionByDefault:
              SSEAlgorithm: AES256
      VersioningConfiguration:
        Status: Enabled
      LifecycleConfiguration:
        Rules:
          - Id: tidy-up
            Status: Enabled
            AbortIncompleteMultipartUpload:
              DaysAfterInitiation: 7
            NoncurrentVersionExpiration:
              NoncurrentDays: 90
          - !If
            - DeletesOldBackups
            - Id: delete-old-backups
              Status: Enabled
              Prefix: ${S3_FOLDER}
              ExpirationInDays: !Ref KeepDays
            - !Ref AWS::NoValue

  BackupBucketPolicy:
    Type: AWS::S3::BucketPolicy
    Properties:
      Bucket: !Ref BackupBucket
      PolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Sid: HttpsOnly
            Effect: Deny
            Principal: '*'
            Action: s3:*
            Resource:
              - !GetAtt BackupBucket.Arn
              - !Sub '\${BackupBucket.Arn}/*'
            Condition:
              Bool:
                aws:SecureTransport: 'false'

  # Turn this off in the IAM Roles Anywhere console to stop the server signing in to AWS.
  TrustAnchor:
    Type: AWS::RolesAnywhere::TrustAnchor
    Properties:
      Name: looselyplanned-backups
      Enabled: true
      Source:
        SourceType: CERTIFICATE_BUNDLE
        SourceData:
          X509CertificateData: |
${certificate}

  BackupRole:
    Type: AWS::IAM::Role
    Properties:
      Description: Loosely Planned adds its backups to the S3 bucket as this role
      MaxSessionDuration: 3600
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              Service: rolesanywhere.amazonaws.com
            Action:
              - sts:AssumeRole
              - sts:TagSession
              - sts:SetSourceIdentity
            Condition:
              ArnEquals:
                aws:SourceArn: !GetAtt TrustAnchor.TrustAnchorArn
      Policies:
        - PolicyName: add-backups
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
              # Only new objects: never in place of a backup that is there.
              - Effect: Allow
                Action: s3:PutObject
                Resource: !Sub '\${BackupBucket.Arn}/${S3_FOLDER}*'
                Condition:
                  'Null':
                    s3:if-none-match: 'false'
              # The parts of a large upload, which make no object until it is completed.
              - Effect: Allow
                Action: s3:PutObject
                Resource: !Sub '\${BackupBucket.Arn}/${S3_FOLDER}*'
                Condition:
                  Bool:
                    s3:ObjectCreationOperation: 'false'
              - Effect: Allow
                Action: s3:AbortMultipartUpload
                Resource: !Sub '\${BackupBucket.Arn}/${S3_FOLDER}*'
              - Effect: Allow
                Action: s3:ListBucket
                Resource: !GetAtt BackupBucket.Arn
                Condition:
                  StringLike:
                    s3:prefix: ${S3_FOLDER}*

  Profile:
    Type: AWS::RolesAnywhere::Profile
    Properties:
      Name: looselyplanned-backups
      Enabled: true
      DurationSeconds: 3600
      RoleArns:
        - !GetAtt BackupRole.Arn

Outputs:
  BucketName:
    Value: !Ref BackupBucket
  TrustAnchorArn:
    Value: !GetAtt TrustAnchor.TrustAnchorArn
  ProfileArn:
    Value: !GetAtt Profile.ProfileArn
  RoleArn:
    Value: !GetAtt BackupRole.Arn
`;
}
