import assert from "node:assert/strict";
import { test } from "node:test";
import { snmp6Value, snmpValue, unroutedPackets } from "./unrouted.ts";

const SNMP = `Ip: Forwarding DefaultTTL InReceives OutNoRoutes
Ip: 1 64 20 4
Udp: InDatagrams NoPorts
Udp: 3 2
UdpLite: InDatagrams NoPorts
UdpLite: 0 9
`;

test("/proc/net/snmp と snmp6 から、経路がなくて届かなかった送信の数を読む", () => {
  assert.equal(snmpValue(SNMP, "Ip", "OutNoRoutes"), 4);
  assert.equal(snmpValue(SNMP, "Udp", "NoPorts"), 2);
  assert.equal(snmpValue(SNMP, "Udp", "ない項目"), null);
  assert.equal(snmpValue("", "Ip", "OutNoRoutes"), null);
  const snmp6 = "Ip6InReceives                   \t8\nIp6OutNoRoutes                  \t5\n";
  assert.equal(snmp6Value(snmp6, "Ip6OutNoRoutes"), 5);
  assert.equal(snmp6Value(snmp6, "Udp6NoPorts"), null);
});

test("サンドボックスの外では数えない", () => {
  assert.equal(process.env.SANDBOX_RUNTIME, undefined);
  assert.equal(unroutedPackets(), null);
});
