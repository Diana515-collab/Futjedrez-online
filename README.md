# FUTJEDREZ Online

FUTJEDREZ is a Node.js web app with public matchmaking, private rooms, player accounts, and a global ELO leaderboard.

## Run locally

```sh
npm start
```

Open `http://localhost:3000`. To let other people connect, deploy the app to a public web host and share its URL.

## Deploy on Render

This repository includes `render.yaml` for Render Blueprints:

1. Sign in to Render and connect your GitHub account.
2. Choose **New → Blueprint** and select `Diana515-collab/futjedrez-online`.
3. Confirm the free web service. Render will build and publish the app at its generated `onrender.com` address.
4. Share that address with players.

The free service can sleep when idle and uses an ephemeral filesystem. User accounts and ELO data stored in `users.json` can be lost when Render restarts or redeploys the service. Active rooms and matchmaking are held in memory and end when the server restarts.
