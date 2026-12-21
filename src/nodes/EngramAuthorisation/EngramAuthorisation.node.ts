import {
  NodeConnectionType,
  type IExecuteFunctions,
  type INodeType,
  type INodeTypeDescription,
  type INodeExecutionData,
} from 'n8n-workflow';
import { authorise } from '../../deferred/NativeAuthorisation';
export class EngramAuthorisation implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Engram Authorisation',
    name: 'engramAuthorisation',
    icon: 'file:engram.png',
    group: ['transform'],
    version: 1,
    description: 'Check one trusted membership decision for this execution',
    defaults: { name: 'Engram Authorisation' },
    inputs: [NodeConnectionType.Main],
    outputs: [NodeConnectionType.Main, NodeConnectionType.Main, NodeConnectionType.Main],
    outputNames: ['Personal', 'Conversation Only', 'Revoked'],
    credentials: [{ name: 'engramAuthorisationApi', required: true }],
    properties: [],
  };
  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    try {
      const value = await authorise(this);
      const out: INodeExecutionData[][] = [[], [], []];
      out[value.route === 'personal' ? 0 : value.route === 'conversation' ? 1 : 2].push({
        json: value,
        pairedItem: { item: 0 },
      });
      return out;
    } catch {
      throw Error('Engram authorisation refused');
    }
  }
}
