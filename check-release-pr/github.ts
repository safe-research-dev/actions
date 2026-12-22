// A small client for the GitHub API. Every response that isn't complete and
// successful throws, so that nothing is decided on partial data. Errors never
// contain the token.

const TIMEOUT_MS = 30_000;
const MAX_PAGES = 100;

const REVIEW_SUMMARY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision
      reviewThreads(first: 100) { totalCount nodes { isResolved } }
    }
  }
}`;

export function createClient(token: string, apiUrl: string, graphqlUrl: string) {
  async function request(url: URL, body?: object) {
    const call = `${body ? "POST" : "GET"} ${url.pathname}`;
    let status: number | undefined;
    try {
      const response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
        body: body && JSON.stringify(body),
        redirect: "manual", // a redirect fails like any other non-2xx response
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = response.status;
      if (response.ok) {
        const data: any = await response.json();
        return { call, data, link: response.headers.get("link") };
      }
    } catch (error: any) {
      // Not the message, which can quote the headers.
      const cause = error.cause?.code ?? error.name;
      throw new Error(`${call}: ${status ? `HTTP ${status}, ` : ""}request failed (${cause})`);
    }
    throw Object.assign(new Error(`${call}: HTTP ${status}`), { status });
  }

  const get = async (path: string): Promise<any> => (await request(new URL(apiUrl + path))).data;

  // All items of a list. `key` names the list if the response wraps it.
  async function list(path: string, key?: string): Promise<any[]> {
    let url = new URL(apiUrl + path);
    url.searchParams.set("per_page", "100");
    const items: any[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { call, data, link } = await request(url);
      const batch = key ? data[key] : data;
      if (!Array.isArray(batch)) throw new Error(`${call}: HTTP 200 without a list`);
      items.push(...batch);
      const next = link?.match(/<([^>]*)>;\s*rel="next"/)?.[1];
      if (!next) {
        if (key && !(items.length >= data.total_count)) {
          throw new Error(`${call}: HTTP 200 with only ${items.length} of ${data.total_count} items`);
        }
        return items;
      }
      // The token is sent along.
      if (new URL(next).origin !== url.origin) {
        throw new Error(`${call}: HTTP 200 with a next page on another origin`);
      }
      url = new URL(next);
    }
    throw new Error(`GET ${url.pathname}: more than ${MAX_PAGES} pages`);
  }

  async function reviewSummary(owner: string, name: string, number: number): Promise<any> {
    const variables = { owner, name, number };
    const { call, data } = await request(new URL(graphqlUrl), { query: REVIEW_SUMMARY, variables });
    const pullRequest = data.data?.repository?.pullRequest;
    if (data.errors || !pullRequest) {
      const errors = data.errors?.map((e: any) => e.message).join(", ") ?? "no pull request";
      throw new Error(`${call}: HTTP 200 with ${errors}`);
    }
    return pullRequest;
  }

  return { get, list, reviewSummary };
}
