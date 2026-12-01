# harborloop-server

The server of Harbor's local edition: the backend, the MCP server, the web app
and the search model, with Postgres carried by npm. You do not install this
yourself. Run:

```
npx harborloop local
```

which installs this package into `~/.harbor/server`, keeps your data in
`~/.harbor/local`, and starts Harbor at http://localhost:4100. Only this
machine can reach it. `harbor local stop` stops it; your rules stay.
