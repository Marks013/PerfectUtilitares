import { get } from "node:http";

const request = get({
  socketPath: process.env.PDF_OFFICE_SOCKET || "/run/pdf-office/convert.sock",
  path: "/health",
  timeout: 1500,
}, (response) => {
  process.exitCode = response.statusCode === 204 ? 0 : 1;
  response.on("error", () => { process.exitCode = 1; });
  response.resume();
});
request.on("error", () => { process.exitCode = 1; });
request.on("timeout", () => {
  process.exitCode = 1;
  request.destroy();
});
