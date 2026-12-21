import type { ICredentialType, INodeProperties } from 'n8n-workflow';
export class EngramAuthorisationApi implements ICredentialType {
  name = 'engramAuthorisationApi';
  displayName = 'Engram Authorisation Policy';
  properties: INodeProperties[] = [
    ...[
      ['workflow', 'Workflow ID'],
      ['source', 'Trusted Policy Node Name'],
      ['issuer', 'Identity Issuer'],
      ['namespaceRoot', 'Namespace Root'],
      ['storePath', 'Embedded Storage Directory'],
      ['personalNode', 'Personal Memory Node Name'],
      ['captureNode', 'Capture Node Name'],
      ['chatNode', 'Conversation Memory Node Name'],
    ].map(([name, displayName]) => ({
      name,
      displayName,
      type: 'string' as const,
      default: '',
      required: true,
      noDataExpression: true,
    })),
    {
      name: 'minimumRevision',
      displayName: 'Minimum Membership Revision',
      type: 'number',
      default: 1,
      typeOptions: { minValue: 1 },
      noDataExpression: true,
    },
    {
      name: 'historyPolicyHash',
      displayName: 'Approved Personal Policy Fingerprint',
      type: 'string',
      default: '',
      noDataExpression: true,
      description:
        'Copy the historyPolicyHash value from an authorised personal admission before allowing personal history on the conversation branch',
    },
    {
      name: 'allowExtraction',
      displayName: 'Allow Personal Extraction',
      type: 'boolean',
      default: false,
    },
    { name: 'allowChat', displayName: 'Allow Conversation Only', type: 'boolean', default: false },
    {
      name: 'allowSharedHistory',
      displayName: 'Allow Shared History',
      type: 'boolean',
      default: false,
    },
    {
      name: 'allowRevoke',
      displayName: 'Allow Membership Revocation',
      type: 'boolean',
      default: false,
    },
    {
      name: 'ttl',
      displayName: 'Maximum Lifetime (Seconds)',
      type: 'number',
      default: 90,
      typeOptions: { minValue: 1, maxValue: 300 },
    },
  ];
}
