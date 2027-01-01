import java.nio.file.Path;
import java.util.Arrays;

// Run by test/shell.mjs, which passes the folder with the page's requests, the
// folder with the real answers, the API version the page sends, and then the
// id of every model the page offers.
public class ShellTests {

  public static void main(String[] args) {
    Path page = Path.of(args[0]);
    Path answers = Path.of(args[1]);
    String version = args[2];
    String[] offered = Arrays.copyOfRange(args, 3, args.length);
    Check.group("the page's own request", () ->
      RequestTest.page(page, offered, version)
    );
    Check.group("the accepted request", RequestTest::run);
    Check.group("the cost and its bound", () -> CostTest.run(offered));
    Check.group("what is released and what is kept", ReleaseTest::run);
    Check.group("the month", MonthTest::run);
    Check.group("the budget", BudgetTest::run);
    Check.group("the error body and message", ErrorTest::run);
    Check.group("the key's shape", KeyTest::run);
    Check.group("the real answers", () -> RealAnswerTest.run(page, answers));
    Check.finish();
  }
}
