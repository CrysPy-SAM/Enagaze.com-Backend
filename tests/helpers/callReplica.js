import { parentPort, workerData } from "node:worker_threads";
import { createServer } from "node:http";
import { User } from "../../src/models/user.model.js";
import { Match } from "../../src/models/match.model.js";
import { Block } from "../../src/models/block.model.js";
import { connectToSocket, terminateDirectCallBetweenUsers } from "../../src/controllers/socketManager.js";
import { initRedisClient, closeRedisClient } from "../../src/services/redis.service.js";
import { initSocketRedisAdapter, closeSocketRedisAdapter } from "../../src/services/socketRedisAdapter.service.js";
import { stubCallHistory } from "./callHistory.js";

stubCallHistory();
User.findById = id => ({ select: async () => ({
    _id: id, status: "active", name: "Fixture", gender: "female", dob: new Date("1996-03-15"),
    isProfileComplete: true, bio: "A complete testing profile", photos: ["https://example.test/photo.jpg"],
}) });
Match.findOne = async () => ({ status: "active" });
Match.find = () => ({ select: () => [] });
Block.isBlockedBidirectional = async () => false;
const server = createServer();
const io = connectToSocket(server);
await initRedisClient();
await initSocketRedisAdapter(io);
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
parentPort.on("message", async action => {
    if (action === "block") {
        await terminateDirectCallBetweenUsers(...workerData);
        return parentPort.postMessage("terminated");
    }
    await io.close();
    await closeSocketRedisAdapter();
    await closeRedisClient();
    parentPort.close();
});
