# Azure infrastructure and local verification

`main.bicep` defines the resource group, UK South Container Apps Consumption environment, Basic registry, managed identity, registry pull role and the HTTPS app with zero to one replica. `preview.bicepparam` uses the existing registry role assignment and reads `SKETCHBOOK_IMAGE_DIGEST`, `SKETCHBOOK_CSRF_TOKEN` and `SKETCHBOOK_SITE_PASSCODE` from the operator's environment. Preserve the current request token for existing browser tabs. For a new environment, supply new secrets and omit the existing role assignment ID.

The Foundry module defines an Entra-only account and project in Sweden Central. GPT‑6.1 Terra is pinned to version `2026-10-26` on `DataZoneStandard` for drawing, assessment and review. The preview parameters enable Foundry for the app's managed identity. HTTPS Basic Auth protects the whole site with username `santa` and a backend-only passcode. The server throttles after 10 failed credential submissions per five-minute window per running replica. The limiter resets on a replica restart.

Voice uses `gpt-live-1` version `2026-09-10` on `GlobalStandard` in Sweden Central. Deploying the resource-group-scoped `foundry.bicep` provisions the Foundry account, project and models independently of the public app. [Microsoft model catalogue](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability)

## Local checks

From the repository root:

```powershell
npm ci
npm test
npm run test:browser
az bicep build --file infra/main.bicep --stdout | Out-Null
```

The automated tests stub provider responses. To check drawing mode manually, run `npm start` and open <http://localhost:3017>. The app binds to loopback in local mode.

## Local checks against Foundry after approval

Use Azure CLI sign-in with **Cognitive Services OpenAI User** on the Foundry account. Take the endpoint and deployment names from the Bicep outputs or an existing authorised Foundry resource. Set these values in the local shell or ignored `.env`:

```dotenv
AI_BACKEND=foundry
AZURE_OPENAI_ENDPOINT=https://<foundry-account>.openai.azure.com
AZURE_OPENAI_DRAWING_DEPLOYMENT=gpt-6.1-terra
AZURE_OPENAI_LIVE_DEPLOYMENT=gpt-live-1
AZURE_OPENAI_IMAGE_DEPLOYMENT=gpt-image-2.5-flare
```

Use the actual voice and image deployment names from the Foundry outputs. Start the app and check that `/api/config` reports `foundry` and the expected model names. Use a synthetic sketch and an adult voice to check a microphone connection, a delegated drawing, an image edit, Undo and Stop. The hosted app uses its managed identity for all three Foundry models. [GPT-Live WebRTC API](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/gpt-live-webrtc) · [Azure Responses API](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses) · [Azure image edits API](https://learn.microsoft.com/en-us/azure/foundry/reference/rest/images-create-image-edit-multipart-images-create-image-edit-json)

## Gallery storage

For the hosted public gallery, register a read/write SMB Azure Files share on
the Container Apps environment and pass the registration name as
`galleryStorageName` when deploying. The share must be writable by the app's
container user. The template mounts it at `/mnt/sketchbook-gallery` so picture
links survive revision changes and scale-to-zero. With an empty name, the
hosted sketchbook offers PNG downloads. For local development, the server
saves to `artifacts/gallery` by default.

Gallery pages and individual saved pictures are public. Creating pictures
keeps the sketchbook's existing write protections, including its passcode
when configured. Each saved picture is a single PNG. Remove that PNG from
the share to remove it from the gallery and disable its link.

The share’s private `.submissions` folder holds gallery contact records when a
visitor supplies an age or opts in to email. Each record includes the picture
link and the submitted details. Use storage access to retrieve these records
for manual follow-up. The public gallery does not serve the folder.

[Configure an Azure Files mount in Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts)
