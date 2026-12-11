import { Rpc } from "@opencode/plugin/rpc";

/** Typed RPC contract shared by ZooKeeper's OpenCode server and TUI parts. */
export const ZooRpc = Rpc.define({
  id: "zookeeper",
  methods: {},
  events: {},
});
