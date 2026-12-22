import neo4j, { type Driver } from 'neo4j-driver';
import { Neo4jStorage } from '../../src/storage/Neo4jStorage';
import { seedAutonomousPersonalCaptureSubject } from '../helpers/autonomousPersonalCaptureBackend';
import { type ResumeHarness } from '../helpers/autonomousPersonalResumeContract';
import { defineRetiredBindingResolveContract } from '../helpers/autonomousPersonalRetiredBindingResolveContract';

// Actual Neo4j only (NEO4J_TEST_URI). The backend clock is the server realtime clock, so lease
// expiry is awaited in real time; a skipped run is not passing evidence.
const uri = process.env.NEO4J_TEST_URI;
const username = process.env.NEO4J_TEST_USERNAME ?? 'neo4j';
const password = process.env.NEO4J_TEST_PASSWORD ?? 'password';
const database = process.env.NEO4J_TEST_DATABASE ?? 'neo4j';
const describeNeo = uri ? describe : describe.skip;

describeNeo('actual Neo4j', () => {
  let harness: ResumeHarness | undefined;
  let driver: Driver | undefined;

  beforeEach(async () => {
    driver = neo4j.driver(
      uri!.replace('://localhost:', '://127.0.0.1:'),
      neo4j.auth.basic(username, password),
    );
    const store = new Neo4jStorage(uri!, username, password, database);
    await store.initialize();
    const seed = await seedAutonomousPersonalCaptureSubject(store);
    harness = {
      store,
      seed,
      workflowId: 'wf-r88',
      advancePast: async (epochMs: number) => {
        const wait = epochMs - Date.now() + 1_500;
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      },
    };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const namespace = harness?.seed.request.namespace;
    try {
      await (harness?.store as Neo4jStorage | undefined)?.close();
      if (driver && namespace) {
        const session = driver.session({ database });
        try {
          await session.run(
            'MATCH (op:AutomaticOperation {namespace:$namespace}) DETACH DELETE op',
            { namespace },
          );
          await session.run(
            'MATCH (n) WHERE n.group_id=$namespace AND (n:Entity OR n:Episode) DETACH DELETE n',
            { namespace },
          );
          await session.run('MATCH (lock:EpisodeGroupLock {group_id:$namespace}) DELETE lock', {
            namespace,
          });
        } finally {
          await session.close();
        }
      }
    } finally {
      await driver?.close();
      driver = undefined;
      harness = undefined;
    }
  });

  defineRetiredBindingResolveContract('neo4j', () => harness!);
});
