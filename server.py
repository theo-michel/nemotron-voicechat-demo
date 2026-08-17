#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp>=3.9"]
# ///
"""Static server + authenticating WebSocket proxy for nvidia/nemotron-voicechat.

The browser speaks the realtime protocol directly; this process only adds the
Authorization header, because the WebSocket constructor in a browser cannot set
one. The API key therefore never reaches the page.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import os
import pathlib
import sys
from typing import Iterator

from aiohttp import ClientSession, ClientWebSocketResponse, WSMsgType, web

ROOT = pathlib.Path(__file__).resolve().parent
STATIC = ROOT / "static"
MAX_MSG = 24 * 1024 * 1024

# The hosted model is an NVCF function, not a /v1/models entry: the gateway routes
# on the `function-id` header, which a browser WebSocket cannot set. Hence this proxy.
DEFAULT_WS_URL = "wss://grpc.nvcf.nvidia.com/v1/realtime"
DEFAULT_FUNCTION_ID = "42c86b5f-545a-4b2f-a83b-90fd71da9912"  # ai-nemotron-voicechat
DEFAULT_MODEL = "nvidia/nemotron-voicechat"

ENV_CANDIDATES = (
    ROOT / ".env",
    ROOT.parent / "innate-os" / ".env",
    pathlib.Path.cwd() / ".env",
)


def _dotenv_values(path: pathlib.Path) -> Iterator[tuple[str, str]]:
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        yield key.strip(), value.strip().strip("'\"")


def load_api_key() -> str:
    if key := os.environ.get("NVIDIA_API_KEY"):
        return key
    for path in ENV_CANDIDATES:
        if not path.is_file():
            continue
        with contextlib.suppress(OSError, UnicodeDecodeError):
            for name, value in _dotenv_values(path):
                if name == "NVIDIA_API_KEY" and value:
                    print(f"[nemotron] using NVIDIA_API_KEY from {path}")
                    return value
    sys.exit(
        "NVIDIA_API_KEY not found. Export it, or put it in one of:\n  "
        + "\n  ".join(str(p) for p in ENV_CANDIDATES)
    )


async def _pump(
    src: web.WebSocketResponse | ClientWebSocketResponse,
    dst: web.WebSocketResponse | ClientWebSocketResponse,
    tag: str,
) -> None:
    async for msg in src:
        if msg.type == WSMsgType.TEXT:
            await dst.send_str(msg.data)
        elif msg.type == WSMsgType.BINARY:
            await dst.send_bytes(msg.data)
        elif msg.type == WSMsgType.ERROR:
            print(f"[nemotron] {tag} error: {src.exception()}")
            break
        else:
            break


async def ws_proxy(request: web.Request) -> web.WebSocketResponse:
    cfg = request.app["cfg"]
    client = web.WebSocketResponse(heartbeat=20.0, max_msg_size=MAX_MSG)
    await client.prepare(request)

    url = cfg["ws_url"]
    headers = {"Authorization": f"Bearer {cfg['api_key']}"}
    if cfg["function_id"]:
        headers["function-id"] = cfg["function_id"]
    print(f"[nemotron] browser connected -> dialing {url}")

    async with ClientSession() as session:
        try:
            upstream = await session.ws_connect(
                url, headers=headers, max_msg_size=MAX_MSG, heartbeat=20.0
            )
        except Exception as exc:  # noqa: BLE001 — surface any dial failure to the page
            detail = f"{type(exc).__name__}: {exc}"
            print(f"[nemotron] upstream connect failed: {detail}")
            await client.send_json(
                {"type": "error", "error": {"code": "proxy_connect_failed", "message": detail}}
            )
            await client.close()
            return client

        print("[nemotron] upstream connected")
        async with upstream:
            tasks = [
                asyncio.create_task(_pump(client, upstream, "browser->nvidia")),
                asyncio.create_task(_pump(upstream, client, "nvidia->browser")),
            ]
            _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    with contextlib.suppress(Exception):
        await client.close()
    print("[nemotron] session closed")
    return client


async def config(request: web.Request) -> web.Response:
    cfg = request.app["cfg"]
    return web.json_response({"upstream": cfg["ws_url"], "model": cfg["model"]})


async def index(_: web.Request) -> web.FileResponse:
    return web.FileResponse(STATIC / "index.html")


def build_app(ws_url: str, model: str, function_id: str, api_key: str) -> web.Application:
    app = web.Application()
    app["cfg"] = {
        "ws_url": ws_url,
        "model": model,
        "function_id": function_id,
        "api_key": api_key,
    }
    app.add_routes(
        [
            web.get("/", index),
            web.get("/config", config),
            web.get("/ws", ws_proxy),
            web.static("/static", STATIC),
        ]
    )
    return app


def main() -> None:
    sys.stdout.reconfigure(line_buffering=True)
    parser = argparse.ArgumentParser(description=__doc__)
    # A PaaS assigns the port and requires binding all interfaces; locally we stay on loopback.
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8777)))
    parser.add_argument(
        "--ws-url",
        default=os.environ.get("NEMOTRON_WS_URL", DEFAULT_WS_URL),
        help="realtime WebSocket endpoint; point at a local NIM to self-host",
    )
    parser.add_argument(
        "--function-id",
        default=os.environ.get("NEMOTRON_FUNCTION_ID", DEFAULT_FUNCTION_ID),
        help="NVCF function id; pass an empty string when talking to a local NIM",
    )
    parser.add_argument("--model", default=os.environ.get("NEMOTRON_MODEL", DEFAULT_MODEL))
    args = parser.parse_args()

    app = build_app(args.ws_url, args.model, args.function_id, load_api_key())
    print(f"[nemotron] upstream : {args.ws_url}")
    print(f"[nemotron] function : {args.function_id or '(none — direct NIM)'}")
    print(f"[nemotron] open     : http://{args.host}:{args.port}")
    web.run_app(app, host=args.host, port=args.port, print=None)


if __name__ == "__main__":
    main()
