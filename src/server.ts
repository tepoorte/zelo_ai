import { createApp } from "./app.js";

const port = Number(process.env.PORT || 3042);
if (!Number.isInteger(port) || port <= 0 || port > 65535)
  throw new Error("PORT invalide");
const { app, close } = createApp();
const host = process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";
const server = app.listen(port, host, () =>
  console.log("Zélo Enhanced écoute sur " + host + ":" + port),
);
function stop() {
  server.close(() => {
    close();
    process.exitCode = 0;
  });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
