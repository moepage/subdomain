import { MAX_BYTES } from "../validation.js";

export function githubClient(token, repository, fetcher = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("Invalid repository.");
  const request = async (url, options = {}) => {
    const response = await fetcher(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "moe-page-review",
        ...options.headers,
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok)
      throw new Error(`GitHub request failed (${response.status}).`);
    return response.status === 204 ? null : response.json();
  };
  const api = (path, options) =>
    request(`https://api.github.com/repos/${repository}${path}`, options);
  // Fetch immutable git blobs in batches, avoiding one HTTP request per existing
  // domain. This keeps reviews below the Workers Free subrequest limit as they grow.
  api.readRecords = async (entries) => {
    const output = new Map();
    const [owner, name] = repository.split("/");
    for (let offset = 0; offset < entries.length; offset += 50) {
      const batch = entries.slice(offset, offset + 50);
      if (
        batch.some(
          (entry) =>
            entry.mode !== "100644" ||
            entry.type !== "blob" ||
            !/^[a-f\d]{40}$/.test(entry.sha) ||
            entry.size > MAX_BYTES,
        )
      )
        throw new Error(
          "Record must be a regular JSON blob no larger than 32 KiB.",
        );
      const fields = batch
        .map(
          (entry, index) =>
            `record${index}: object(oid: "${entry.sha}") { ... on Blob { text byteSize isBinary } }`,
        )
        .join("\n");
      const result = await request("https://api.github.com/graphql", {
        method: "POST",
        body: {
          query: `query($owner:String!, $name:String!) { repository(owner:$owner, name:$name) { ${fields} } }`,
          variables: { owner, name },
        },
      });
      if (result.errors?.length || !result.data?.repository)
        throw new Error("GitHub could not read the complete record batch.");
      batch.forEach((entry, index) => {
        const blob = result.data.repository[`record${index}`];
        if (
          !blob ||
          blob.isBinary ||
          typeof blob.text !== "string" ||
          blob.byteSize > MAX_BYTES ||
          Buffer.byteLength(blob.text) > MAX_BYTES
        )
          throw new Error(
            "Record must be a UTF-8 JSON blob no larger than 32 KiB.",
          );
        output.set(entry.path, blob.text);
      });
    }
    return output;
  };
  return api;
}
