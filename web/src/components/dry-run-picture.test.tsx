import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { DryRunPicture } from "./dry-run-picture";

test("a dry run's picture is asked for at the width it is drawn on a 3x screen", () => {
  const picture = renderToString(<DryRunPicture postId="a b" />);

  expect(picture).toContain('src="/api/posts/a%20b/frame?width=480"');
  expect(picture).toContain("max-w-40");
});
