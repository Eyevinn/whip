import { mock as tsMock, reset, instance, when, anything, verify, anyString } from 'ts-mockito'
import { mock } from 'node:test'
import { SmbProtocol } from '../../../src/smb/smbProtocol'
import { BroadcasterClient } from '../../../src/broadcasterClient'
import type { SfuWhipResource as SfuWhipResourceType } from '../../../src/whip/sfu/sfuWhipResource'

const SDP = "v=0\r\n" +
  "o=- 3125943358136748722 2 IN IP4 127.0.0.1\r\n" +
  "s=-\r\n" +
  "t=0 0\r\n" +
  "a=group:BUNDLE 0\r\n" +
  "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
  "c=IN IP4 0.0.0.0\r\n" +
  "a=ice-ufrag:FfqY\r\n" +
  "a=ice-pwd:jm9+mJGbRVvm0GHPm0zYCiR9\r\n" +
  "a=fingerprint:sha-256 B0:53:33:06:5B:2F:03:AD:C5:2D:59:B8:96:74:9F:19:39:76:38:76:F0:BD:1B:38:52:D3:C8:25:6E:45:39:D7\r\n" +
  "a=setup:actpass\r\n" +
  "a=mid:0\r\n" +
  "a=sendonly\r\n" +
  "a=rtcp-mux\r\n" +
  "a=rtpmap:111 opus/48000/2\r\n" +
  "a=ssrc:1719004830 cname:wlcEKuJOsdPyf0rd\r\n";

const ENDPOINT_DESCRIPTION = '{"audio":{"payload-type":{"channels":2,"clockrate":48000,"id":111,"name":"opus","parameters":{},"rtcp-fbs":[]},"rtp-hdrexts":[],"ssrcs":[1202833541]},"bundle-transport":{"dtls":{"hash":"C6:7E:28:15:15:EE:94:27:97:B2:2E:FB:C9:0F:F9:10:98:F6:D4:93:FA:6E:BD:C9:C9:83:EB:F9:6C:FD:F2:44","setup":"actpass","type":"sha-256"},"ice":{"candidates":[],"pwd":"5hjxS4H1Lu853HWahE52d4TW","ufrag":"s4VRnuPHoTgTT2"},"rtcp-mux":true},"video":{"payload-types":[],"rtp-hdrexts":[],"ssrc-attributes":[],"ssrc-groups":[],"ssrcs":[871456177]}}';
const SMB_ORIGIN_URL = 'http://localhost:8080/conferences/';
const SMB_EDGE_URL = 'http://localhost:8081/conferences/';
const MODULE_PATH = '../../../src/whip/sfu/sfuWhipResource';

const ENV_VARS = ['SFU_HEALTH_CHECK_INITIAL_DELAY_MS', 'SFU_HEALTH_CHECK_INTERVAL_MS'];

// The health-check timings are read once at module load, so load a fresh
// copy of the module with the given environment.
function loadSfuWhipResource(env: Record<string, string>): typeof SfuWhipResourceType {
  const saved: Record<string, string | undefined> = {};
  ENV_VARS.forEach((name) => { saved[name] = process.env[name]; });
  Object.assign(process.env, env);
  const resolved = require.resolve(MODULE_PATH);
  delete require.cache[resolved];
  try {
    return require(MODULE_PATH).SfuWhipResource;
  } finally {
    delete require.cache[resolved];
    ENV_VARS.forEach((name) => {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    });
  }
}

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

const broadcasterClient = tsMock(BroadcasterClient);
const smbProtocol = tsMock(SmbProtocol);

describe('SfuWhipResource health-check timings', () => {
  let resource: SfuWhipResourceType | undefined;

  beforeEach(() => {
    when(smbProtocol.allocateConference(SMB_ORIGIN_URL)).thenResolve('originId');
    when(smbProtocol.allocateConference(SMB_EDGE_URL)).thenResolve('edgeId');
    when(smbProtocol.allocateEndpoint(anyString(), anything(), anything(), anything(), anything(), anything())).thenResolve(JSON.parse(ENDPOINT_DESCRIPTION));
    when(smbProtocol.getConferences(anyString())).thenResolve(['originId']);
    when(smbProtocol.getEndpoints(anyString(), anything())).thenResolve([]);
    mock.timers.enable({ apis: ['setTimeout'] });
  });

  afterEach(async () => {
    await resource?.destroy();
    resource = undefined;
    mock.timers.reset();
    reset(broadcasterClient);
    reset(smbProtocol);
  });

  async function connect(SfuWhipResource: typeof SfuWhipResourceType) {
    resource = new SfuWhipResource(() => instance(smbProtocol), SDP, 'channelId');
    resource.setOriginSfuUrl(SMB_ORIGIN_URL);
    resource.assignBroadcasterClients([{
      client: instance(broadcasterClient),
      sfuUrl: SMB_EDGE_URL
    }]);
    await resource.connect();
    await flushPromises();
  }

  async function tick(ms: number) {
    mock.timers.tick(ms);
    await flushPromises();
  }

  it('runs the first and following health checks at the configured delays', async () => {
    const SfuWhipResource = loadSfuWhipResource({
      SFU_HEALTH_CHECK_INITIAL_DELAY_MS: '3000',
      SFU_HEALTH_CHECK_INTERVAL_MS: '500'
    });
    await connect(SfuWhipResource);

    await tick(2999);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).never();
    await tick(1);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).once();

    await tick(499);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).once();
    await tick(1);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).twice();

    await tick(500);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).thrice();
  });

  it('falls back to the defaults for non-numeric or non-positive values', async () => {
    const SfuWhipResource = loadSfuWhipResource({
      SFU_HEALTH_CHECK_INITIAL_DELAY_MS: 'abc',
      SFU_HEALTH_CHECK_INTERVAL_MS: '-5'
    });
    await connect(SfuWhipResource);

    await tick(14999);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).never();
    await tick(1);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).once();

    await tick(9999);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).once();
    await tick(1);
    verify(smbProtocol.getConferences(SMB_ORIGIN_URL)).twice();
  });
});
