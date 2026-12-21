<!-- Copy to <repo-id>.md (git-ignored), named after the repository's id in factory.yaml. -->

- This service runs on Linux in the factory: the session starts from the branch set as `baseBranch`, which adds what it needs to build and run here. Do not change those files.
- Run `dotnet test` before you finish. For end-to-end checks start the whole product with `factory-app start` (it runs the Aspire AppHost, including its database containers) and stop it with `factory-app stop`.
