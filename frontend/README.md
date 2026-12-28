# App Notes — Frontend (`frontend/`)

React 19 + Vite 8 + Tailwind CSS v4 single-page application for App Notes.

For full project architecture, backend setup, environment variables, and security documentation, see the root [README.md](../README.md).

## Local Development

```bash
cd frontend
npm install
cp .env.example .env
npm run dev
```

## Available Scripts

- `npm run dev` — Start the Vite development server (`http://localhost:5173`)
- `npm run build` — Build the production bundle into `frontend/dist`
- `npm run lint` — Run ESLint across the frontend source
- `npm run preview` — Preview the production build locally
