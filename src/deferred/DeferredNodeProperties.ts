import * as path from 'node:path';
import type { IDataObject, IExecuteFunctions, INodeProperties } from 'n8n-workflow';
import { resolveStoragePath } from '../utils/helpers';
import {
  checkDeferredDowngrade,
  exportDeferredStore,
  quarantineDeferredStore,
  recoverDeferredStore,
  restoreDeferredStore,
  verifyDeferredExport,
} from './DeferredLifecycle';
import { verifyDeferredPython } from './DeferredPreflight';
import { isUsableConfiguredPythonPath } from './DeferredPython';
import {
  inspectDeferredFailedTurns,
  resolveDeferredFailedTurn,
  resolveDeferredRetiredBindingFailedTurn,
} from './DeferredResolve';
import { createStorage } from '../storage/StorageFactory';
import { GraphologyStorage } from '../storage/GraphologyStorage';
import * as fs from 'node:fs';

const pythonPathDescription =
  'Absolute path of the Python interpreter (3.9 or later) that runs deferred memory. No interpreter is searched for.';

/** Memory node: opt-in deferred mode (default Disabled keeps the existing memory path). */
export const deferredMemoryNodeProperties: INodeProperties[] = [
  {
    displayName: 'Require Engram Authorisation',
    name: 'requireEngramAuthorisation',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    description:
      'Whether to require a native decision for this execution. Use only with deferred embedded memory.',
  },
  {
    displayName: 'Deferred Memory',
    name: 'deferredMemoryMode',
    type: 'options',
    noDataExpression: true,
    options: [
      { name: 'Disabled', value: 'disabled' },
      { name: 'Conversation Only (Private Lab)', value: 'conversation' },
      {
        name: 'Enabled',
        value: 'deferred',
        description:
          'Read and save through the deferred memory journal. Queued turns are shown as pending, never as facts.',
      },
    ],
    default: 'disabled',
    displayOptions: {
      show: {
        '@version': [3],
        backend: ['embedded'],
      },
    },
  },
  {
    displayName: 'Python Interpreter Path',
    name: 'deferredPythonPath',
    type: 'string',
    noDataExpression: true,
    default: '',
    placeholder: '/absolute/path/to/python3',
    description: pythonPathDescription,
    displayOptions: {
      show: {
        '@version': [3],
        backend: ['embedded'],
        deferredMemoryMode: ['deferred', 'conversation'],
      },
    },
  },
];

/** Admin node: deferred capture mode on Capture Human, and the deferred store lifecycle resource. */
export const deferredAdminNodeProperties: INodeProperties[] = [
  {
    displayName: 'Require Engram Authorisation',
    name: 'requireEngramAuthorisation',
    type: 'boolean',
    default: false,
    noDataExpression: true,
    description:
      'Whether to require a native decision for this execution. Use only with deferred embedded memory.',
  },
  {
    displayName: 'Deferred Capture',
    name: 'automaticDeferredMode',
    type: 'options',
    noDataExpression: true,
    options: [
      { name: 'Disabled', value: 'disabled' },
      {
        name: 'Queue',
        value: 'deferred',
        description:
          'Admit the human turn into the deferred journal and return a queued acknowledgement',
      },
      {
        name: 'Process One Queued Turn',
        value: 'worker',
        description: 'Process one queued turn for this actor now. Nothing runs in the background.',
      },
    ],
    default: 'disabled',
    displayOptions: {
      show: {
        '@version': [3],
        backend: ['embedded'],
        resource: ['automaticMemory'],
        operation: ['captureHuman'],
      },
    },
  },
  {
    displayName: 'Python Interpreter Path',
    name: 'deferredPythonPath',
    type: 'string',
    noDataExpression: true,
    default: '',
    placeholder: '/absolute/path/to/python3',
    description: pythonPathDescription,
    displayOptions: {
      show: {
        '@version': [3],
        backend: ['embedded'],
        resource: ['automaticMemory'],
        operation: ['captureHuman'],
        automaticDeferredMode: ['deferred', 'worker'],
      },
    },
  },
  {
    displayName: 'Operation',
    name: 'operation',
    type: 'options',
    noDataExpression: true,
    default: 'deferredCheckDowngrade',
    options: [
      {
        name: 'Check Downgrade',
        value: 'deferredCheckDowngrade',
        action: 'Check whether an earlier release can be installed safely',
      },
      {
        name: 'Export',
        value: 'deferredExport',
        action: 'Export the graph and the deferred journal together',
      },
      {
        name: 'Verify Export',
        value: 'deferredVerifyExport',
        action: 'Verify a deferred store export',
      },
      {
        name: 'Quarantine',
        value: 'deferredQuarantine',
        action: 'Move the deferred store aside after a verified export',
      },
      {
        name: 'Restore',
        value: 'deferredRestore',
        action: 'Restore a verified export into an empty store location',
      },
      {
        name: 'Recover',
        value: 'deferredRecover',
        action: 'Complete or roll back an interrupted lifecycle operation',
      },
      {
        name: 'Inspect Failed Turns',
        value: 'deferredInspectFailed',
        action: 'List turns that failed processing and whether each can be resolved',
      },
      {
        name: 'Resolve Failed Turn',
        value: 'deferredResolveFailed',
        action: 'Cancel one failed turn so it no longer blocks new turns',
      },
      {
        name: 'Resolve Retired Binding Failed Turn',
        value: 'deferredResolveRetiredFailed',
        action: 'Cancel one failed turn admitted under an earlier binding revision',
      },
    ],
    displayOptions: { show: { resource: ['deferredStore'], '@version': [3] } },
  },
  {
    displayName: 'Memory Workflow ID',
    name: 'deferredStoreWorkflowId',
    type: 'string',
    default: '',
    required: true,
    description: 'Workflow that owns the memory store',
    displayOptions: { show: { resource: ['deferredStore'], '@version': [3] } },
  },
  {
    displayName: 'Export Directory',
    name: 'deferredExportDirectory',
    type: 'string',
    default: '',
    required: true,
    description:
      'Absolute directory of the export. Export requires a new directory; the others read an existing export.',
    displayOptions: {
      show: {
        resource: ['deferredStore'],
        '@version': [3],
        operation: [
          'deferredExport',
          'deferredVerifyExport',
          'deferredQuarantine',
          'deferredRestore',
        ],
      },
    },
  },
  {
    displayName: 'Python Interpreter Path',
    name: 'deferredPythonPath',
    type: 'string',
    noDataExpression: true,
    default: '',
    placeholder: '/absolute/path/to/python3',
    description: pythonPathDescription,
    displayOptions: {
      show: {
        resource: ['deferredStore'],
        '@version': [3],
        operation: [
          'deferredCheckDowngrade',
          'deferredInspectFailed',
          'deferredResolveFailed',
          'deferredResolveRetiredFailed',
          'deferredExport',
          'deferredVerifyExport',
          'deferredQuarantine',
          'deferredRestore',
        ],
      },
    },
  },
  ...failedTurnProperties(),
];

function failedTurnProperties(): INodeProperties[] {
  const both = {
    resource: ['deferredStore'],
    '@version': [3],
    operation: ['deferredInspectFailed', 'deferredResolveFailed', 'deferredResolveRetiredFailed'],
  };
  const resolveOnly = {
    resource: ['deferredStore'],
    '@version': [3],
    operation: ['deferredResolveFailed', 'deferredResolveRetiredFailed'],
  };
  const currentOnly = {
    resource: ['deferredStore'],
    '@version': [3],
    operation: ['deferredResolveFailed'],
  };
  const retiredOnly = {
    resource: ['deferredStore'],
    '@version': [3],
    operation: ['deferredResolveRetiredFailed'],
  };
  const field = (
    displayName: string,
    name: string,
    description: string,
    show: NonNullable<INodeProperties['displayOptions']>['show'],
    type: 'string' | 'number' = 'string',
  ): INodeProperties => ({
    displayName,
    name,
    type,
    default: type === 'number' ? 0 : '',
    required: true,
    description,
    displayOptions: { show },
  });
  return [
    field(
      'Namespace',
      'deferredFailedNamespace',
      'Namespace of the actor whose turns are inspected',
      both,
    ),
    field('Issuer', 'deferredFailedIssuer', 'Issuer of the actor binding', both),
    field(
      'Actor Reference',
      'deferredFailedActorReference',
      'Actor reference of the actor binding',
      both,
    ),
    field(
      'Turn',
      'deferredFailedTurn',
      'Turn identifier of the failed turn, as listed by Inspect Failed Turns',
      resolveOnly,
    ),
    field(
      'Expected Sequence',
      'deferredFailedSequence',
      'Sequence of the failed turn, as listed by Inspect Failed Turns',
      resolveOnly,
      'number',
    ),
    field(
      'Expected Operation ID',
      'deferredFailedOperationId',
      'Operation ID of the failed turn, as listed by Inspect Failed Turns',
      resolveOnly,
    ),
    field(
      'Expected Binding Revision',
      'deferredFailedBindingRevision',
      'Current revision of the actor binding, as listed by Inspect Failed Turns',
      currentOnly,
      'number',
    ),
    ...(
      [
        ['Historical', 'deferredRetiredHistorical', 'historicalBinding of the failed turn'],
        ['Current', 'deferredRetiredCurrent', 'currentBinding'],
      ] as const
    ).flatMap(([label, prefix, source]) => [
      field(
        `${label} Binding ID`,
        `${prefix}BindingId`,
        `Binding ID from ${source}, as listed by Inspect Failed Turns`,
        retiredOnly,
      ),
      field(
        `${label} Binding Revision`,
        `${prefix}Revision`,
        `Revision from ${source}, as listed by Inspect Failed Turns`,
        retiredOnly,
        'number',
      ),
      field(
        `${label} Subject ID`,
        `${prefix}SubjectId`,
        `Subject ID from ${source}, as listed by Inspect Failed Turns`,
        retiredOnly,
      ),
      field(
        `${label} Binding Fingerprint`,
        `${prefix}Fingerprint`,
        `Fingerprint from ${source}, as listed by Inspect Failed Turns`,
        retiredOnly,
      ),
    ]),
    field(
      'Authorized By',
      'deferredFailedAuthorizedBy',
      'Operator identity recorded in the audit',
      resolveOnly,
    ),
    field('Reason', 'deferredFailedReason', 'Reason recorded in the audit', resolveOnly),
  ];
}

/** Existing store only (never created); embedded GraphologyStorage through the factory. */
async function openExistingEmbeddedStore(persistPath: string): Promise<GraphologyStorage> {
  if (!fs.existsSync(persistPath))
    throw new Error('Memory store not found; verify the workflow ID and storage directory');
  const storage = createStorage({ backend: 'embedded', persistPath });
  if (!(storage instanceof GraphologyStorage))
    throw new Error('Deferred store operations require the embedded backend');
  await storage.initialize();
  return storage;
}

export const DEFERRED_STORE_RESOURCE = 'deferredStore';

/**
 * Deferred store lifecycle for one Admin execution. Runs without opening the graph store (an interrupted operation
 * must stay recoverable). Every operation takes the store's lifecycle lock; stop all writers of the store first.
 */
export async function executeDeferredStoreOperation(
  ctx: Pick<IExecuteFunctions, 'getNode' | 'getNodeParameter'>,
  operation: string,
  itemIndex: number,
): Promise<IDataObject> {
  if (ctx.getNodeParameter('backend', itemIndex, 'embedded') !== 'embedded')
    throw new Error('Deferred store operations require the embedded backend');
  const workflowId = String(ctx.getNodeParameter('deferredStoreWorkflowId', itemIndex, '')).trim();
  if (!workflowId) throw new Error('Memory Workflow ID is required');
  const persistPath = resolveStoragePath({
    customStoragePath: ctx.getNodeParameter('customStoragePath', itemIndex, '') as string,
    workflowId,
  });
  if (operation === 'deferredRecover')
    return { ...(await recoverDeferredStore(persistPath)) } as IDataObject;

  const parameters = ctx.getNode().parameters as Record<string, unknown>;
  const pythonPath = Object.getOwnPropertyDescriptor(parameters, 'deferredPythonPath')?.value;
  if (!isUsableConfiguredPythonPath(pythonPath))
    throw new Error('An absolute Python Interpreter Path is required');
  const python = verifyDeferredPython(pythonPath);
  if (operation === 'deferredCheckDowngrade')
    return { ...(await checkDeferredDowngrade(persistPath, python)) } as IDataObject;

  if (
    operation === 'deferredInspectFailed' ||
    operation === 'deferredResolveFailed' ||
    operation === 'deferredResolveRetiredFailed'
  ) {
    const read = (name: string) => ctx.getNodeParameter(name, itemIndex, '') as unknown;
    const actor = {
      namespace: String(read('deferredFailedNamespace')),
      issuer: String(read('deferredFailedIssuer')),
      actorReference: String(read('deferredFailedActorReference')),
    };
    const storage = await openExistingEmbeddedStore(persistPath);
    if (operation === 'deferredInspectFailed')
      return { ...(await inspectDeferredFailedTurns(storage, python, actor)) } as IDataObject;
    if (operation === 'deferredResolveRetiredFailed') {
      const binding = (prefix: string) => ({
        bindingId: String(read(`${prefix}BindingId`)),
        revision: Number(read(`${prefix}Revision`)),
        subjectId: String(read(`${prefix}SubjectId`)),
        fingerprint: String(read(`${prefix}Fingerprint`)),
      });
      return {
        ...(await resolveDeferredRetiredBindingFailedTurn(storage, python, {
          ...actor,
          turn: String(read('deferredFailedTurn')),
          expectedSequence: Number(read('deferredFailedSequence')),
          expectedOperationId: String(read('deferredFailedOperationId')),
          historicalBinding: binding('deferredRetiredHistorical'),
          expectedCurrentBinding: binding('deferredRetiredCurrent'),
          authorizedBy: String(read('deferredFailedAuthorizedBy')),
          reason: String(read('deferredFailedReason')),
        })),
      } as unknown as IDataObject;
    }
    return {
      ...(await resolveDeferredFailedTurn(storage, python, {
        ...actor,
        turn: String(read('deferredFailedTurn')),
        expectedSequence: Number(read('deferredFailedSequence')),
        expectedOperationId: String(read('deferredFailedOperationId')),
        expectedRevision: Number(read('deferredFailedBindingRevision')),
        authorizedBy: String(read('deferredFailedAuthorizedBy')),
        reason: String(read('deferredFailedReason')),
      })),
    } as unknown as IDataObject;
  }

  const directory = String(ctx.getNodeParameter('deferredExportDirectory', itemIndex, '')).trim();
  if (!path.isAbsolute(directory)) throw new Error('An absolute Export Directory is required');
  switch (operation) {
    case 'deferredExport':
      return { ...(await exportDeferredStore(persistPath, directory, python)) } as IDataObject;
    case 'deferredVerifyExport':
      return { ...(await verifyDeferredExport(directory, python)) } as IDataObject;
    case 'deferredQuarantine':
      return {
        ...(await quarantineDeferredStore(persistPath, python, { exportDir: directory })),
      } as IDataObject;
    case 'deferredRestore':
      return { ...(await restoreDeferredStore(persistPath, directory, python)) } as IDataObject;
    default:
      throw new Error(`Unknown deferred store operation: ${operation}`);
  }
}
