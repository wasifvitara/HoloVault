import android.content.SharedPreferences;
import java.nio.file.Files;
import java.nio.file.Path;
import org.json.*;

// Real answers to the page's own request, one from each model on 1 January
// 2027, as Anthropic sent them but for the message id, which is made up. The
// costs were worked out by hand from the token counts and the price list.
class RealAnswerTest {

  private static void costs(Path page, Path answers, String model, long cost)
    throws Exception {
    String answer = Files.readString(answers.resolve(model + ".json"));
    JSONObject request = Shell.checked(RequestTest.fromPage(page, model));
    long most = Shell.most(request);
    Check.that(model + ": cost", Shell.cost(answer, model, most), cost);
    Check.that(model + ": more was set aside", most > cost, true);

    StandIns.Disk disk = new StandIns.Disk();
    SharedPreferences p = disk.open();
    String month = Shell.month(p);
    Check.that(model + ": set aside", Shell.setAside(p, month, most), null);
    Check.that(model + ": held meanwhile", disk.total(), most + "/1");
    Shell.settle(p, month, most, cost);
    Check.that(model + ": settled", disk.total(), cost + "/1");

    disk = new StandIns.Disk();
    Shell.Reply reply = Shell.converse(
      new StandIns.Connection(StandIns.Fault.NONE, 200, answer),
      disk.open(),
      model,
      most
    );
    Check.that(model + ": the whole exchange", disk.total(), cost + "/1");
    Check.that(model + ": passed on unchanged", reply.body, answer);
  }

  static void run(Path page, Path answers) throws Exception {
    costs(page, answers, Shell.OPUS, 1464 * 4000 + 48 * 20000);
    costs(page, answers, Shell.SONNET, 1464 * 2000 + 52 * 10000);
    costs(page, answers, Shell.HAIKU, 1422 * 100 + 89 * 500);
  }
}
