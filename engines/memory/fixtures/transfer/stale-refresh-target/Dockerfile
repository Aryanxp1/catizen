ARG RUNNER_IMAGE=catizen-runner:kickoff
FROM ${RUNNER_IMAGE}
# npm tarball integrity pinned by package-lock.json; npm reports gitHead b3760e5cb06ed775dff3314b3f44c6b065b781f2 but it does not resolve on GitHub.
LABEL org.catizen.source.revision="sha512-SZFJpZU77ce8+orZ25gEfx92wrcnX9yGi70xnp6FgOK/MGm8cvmu0ynMkWsiT3f9ZYs7E3JE6DHTTnNVgI43FQ=="
COPY node_modules/stale-while-revalidate-cache /swr
