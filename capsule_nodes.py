"""
ComfyUI custom node for the Capsule Video API.

Provides the Capsule Video Render node: submits a template export to Capsule,
polls until done, optionally downloads the MP4, and exposes the result for
in-canvas video preview.

A companion JS extension (web/capsule.js) fetches the template schema via the
/capsule/template_inputs backend route and renders one widget per template
input field, mirroring values into the serialized `inputs_json` widget.

Default project_id points at:
  https://studio.capsule.video/6a08961d8bd03f3f34b4e427
"""

import json
import os
import time

import requests

# ComfyUI's native VIDEO type. Wraps a local file path and is accepted by
# SaveVideo, GetVideoComponents, etc. Available since the 2024 video API
# refresh; if you're on an older ComfyUI, update to use this node.
from comfy_api.input_impl import VideoFromFile

DEFAULT_PROJECT_ID = "6a08961d8bd03f3f34b4e427"
API_BASE = "https://studio-api.capsule.video/api"
SETTINGS_KEY = "Capsule.APIKey"

# Polling/timeout constants — previously per-node widgets, now hardcoded
# since users had no reason to tune them per render.
POLL_INTERVAL_SEC = 3
TIMEOUT_SEC = 600

# Tell ComfyUI to serve files from ./web for the frontend extension
WEB_DIRECTORY = "./web"


def _auth_headers(api_key, with_content_type=False):
    h = {"Authorization": f"users API-Key {api_key}"}
    if with_content_type:
        h["Content-Type"] = "application/json"
    return h


def _get_api_key():
    """Resolve the Capsule API key, preferring Comfy's per-user settings.

    Lookup order:
      1. ComfyUI settings file: user/default/comfy.settings.json[SETTINGS_KEY]
      2. CAPSULE_API_KEY environment variable
    Returns "" if neither is set; callers should raise a user-facing error.
    """
    try:
        import folder_paths  # provided by ComfyUI
        settings_path = os.path.join(
            folder_paths.base_path, "user", "default", "comfy.settings.json"
        )
        if os.path.exists(settings_path):
            with open(settings_path, "r") as f:
                v = json.load(f).get(SETTINGS_KEY, "") or ""
            if v:
                return v.strip()
    except Exception as e:
        print(f"[Capsule] Could not read ComfyUI settings file: {e}")
    return os.environ.get("CAPSULE_API_KEY", "").strip()


_API_KEY_HELP = (
    "Capsule API key not configured. Set it in ComfyUI's Settings panel "
    "under 'Capsule API Key', or export CAPSULE_API_KEY in your environment."
)


# ---------------------------------------------------------------------------
# Backend HTTP route: lets the JS extension fetch the template schema.
# The browser posts {api_key, project_id} to the local Comfy server, which
# proxies to Capsule. Fine for local/self-hosted; for shared deployments
# consider reading the key from an env var instead.
# ---------------------------------------------------------------------------
try:
    from aiohttp import web
    from server import PromptServer  # type: ignore

    @PromptServer.instance.routes.post("/capsule/template_inputs")
    async def _capsule_template_inputs(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "invalid JSON body"}, status=400)

        project_id = (data.get("project_id") or "").strip()
        if not project_id:
            return web.json_response({"error": "project_id required"}, status=400)

        api_key = _get_api_key()
        if not api_key:
            return web.json_response({"error": _API_KEY_HELP}, status=400)

        url = f"{API_BASE}/projects/{project_id}/templateInputs"
        try:
            r = requests.get(url, headers=_auth_headers(api_key), timeout=30)
        except Exception as e:
            return web.json_response({"error": f"request failed: {e}"}, status=502)

        if r.status_code >= 400:
            return web.json_response(
                {"error": f"Capsule API {r.status_code}", "body": r.text[:1000]},
                status=r.status_code,
            )

        try:
            return web.json_response(r.json())
        except Exception:
            return web.json_response(
                {"error": "Capsule returned non-JSON", "body": r.text[:1000]},
                status=502,
            )

except ImportError:
    # Imported outside ComfyUI (e.g. testing) — skip route registration
    pass


# ---------------------------------------------------------------------------
# Nodes
# ---------------------------------------------------------------------------
class CapsuleVideoRender:
    """Submit a Capsule template export, poll until done, optionally download.

    Form fields for the template inputs are added dynamically by the JS
    extension (web/capsule.js). Their values are mirrored into the
    `inputs_json` widget, which is the only thing this Python node reads."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "project_id": ("STRING", {"default": DEFAULT_PROJECT_ID}),
                "aspect_ratio": (["Wide", "Square", "Vertical"], {"default": "Wide"}),
                "download_local": ("BOOLEAN", {"default": True}),
                # Bridge for the dynamic template-field values. The JS
                # extension writes here; the user never sees this widget
                # (hidden by capsule.js).
                "inputs_json": ("STRING", {"default": "{}"}),
            }
        }

    RETURN_TYPES = ("VIDEO", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("video", "video_url", "local_path", "export_id")
    FUNCTION = "render"
    CATEGORY = "Capsule"
    OUTPUT_NODE = True

    def render(
        self,
        project_id,
        aspect_ratio,
        download_local,
        inputs_json,
    ):
        api_key = _get_api_key()
        if not api_key:
            raise ValueError(_API_KEY_HELP)

        try:
            inputs = json.loads(inputs_json) if inputs_json.strip() else {}
        except json.JSONDecodeError as e:
            raise ValueError(f"inputs_json is not valid JSON: {e}")

        # 1. Submit export
        submit_url = f"{API_BASE}/projects/{project_id}/templateExport"
        payload = {"inputs": inputs, "aspectRatios": [aspect_ratio]}
        print(f"[Capsule] POST {submit_url}")
        r = requests.post(
            submit_url,
            headers=_auth_headers(api_key, with_content_type=True),
            json=payload,
            timeout=30,
        )
        r.raise_for_status()
        data = r.json()
        export_ids = data.get("exportIds", [])
        if not export_ids:
            raise RuntimeError(f"No exportIds in response: {data}")
        export_id = export_ids[0]
        print(f"[Capsule] Export submitted: {export_id}")

        # 2. Poll
        poll_url = f"{API_BASE}/exports/{export_id}?depth=0"
        start = time.time()
        cloud_url = ""
        cloud_job_id = ""
        last_status = None
        while time.time() - start < TIMEOUT_SEC:
            pr = requests.get(poll_url, headers=_auth_headers(api_key), timeout=30)
            pr.raise_for_status()
            d = pr.json()
            status = d.get("status", "")
            if status != last_status:
                print(f"[Capsule] Status: {status}")
                last_status = status
            if status == "completed":
                cloud_url = d.get("cloudUrl", "")
                cloud_job_id = d.get("cloudJobId", "")
                if not cloud_url and cloud_job_id:
                    cloud_url = f"https://render.capsule.video/media/{cloud_job_id}"
                break
            if status == "failed":
                raise RuntimeError(f"Capsule export failed: {json.dumps(d)}")
            time.sleep(POLL_INTERVAL_SEC)

        if not cloud_url:
            raise TimeoutError(f"Capsule export timed out after {TIMEOUT_SEC}s")

        print(f"[Capsule] Video URL: {cloud_url}")

        # 3. Download the rendered MP4. We always download — the VIDEO
        # output requires bytes on disk. `download_local` only chooses
        # where: /output/ to keep it (and expose it via `local_path`),
        # /temp/ to treat it as transient.
        import folder_paths  # provided by ComfyUI
        if download_local:
            out_dir = folder_paths.get_output_directory()
            file_type = "output"
        else:
            out_dir = folder_paths.get_temp_directory()
            file_type = "temp"
        os.makedirs(out_dir, exist_ok=True)
        filename = f"capsule_{export_id}.mp4"
        file_path = os.path.join(out_dir, filename)
        with requests.get(cloud_url, stream=True, timeout=600) as dl:
            dl.raise_for_status()
            with open(file_path, "wb") as f:
                for chunk in dl.iter_content(chunk_size=1024 * 1024):
                    if chunk:
                        f.write(chunk)
        print(f"[Capsule] Saved to {file_path}")

        # Wrap the file as ComfyUI's VIDEO type so it pipes into SaveVideo,
        # GetVideoComponents, etc.
        video = VideoFromFile(file_path)
        # Expose `local_path` only when the user opted in — preserves the
        # previous contract that /output/ is the user-facing persistence dir.
        local_path = file_path if download_local else ""

        preview_info = {
            "filename": filename,
            "subfolder": "",
            "type": file_type,  # /view route accepts "output" and "temp"
            "cloud_url": cloud_url,
            "has_local": True,
        }
        return {
            "ui": {"capsule_video": [preview_info]},
            "result": (video, cloud_url, local_path, export_id),
        }


NODE_CLASS_MAPPINGS = {
    "CapsuleVideoRender": CapsuleVideoRender,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "CapsuleVideoRender": "Capsule Video Render",
}
