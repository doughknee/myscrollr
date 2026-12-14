use std::time::Duration;

use tokio::{sync::watch, time};

use crate::{
    database::{PgPool, get_demand_symbols},
    initialize_symbols,
    log::warn,
    types::FinanceState,
};

const REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Never replace a working set with a failed or stalled read.
pub(crate) async fn refresh(pool: &PgPool, current: &mut Vec<String>) -> bool {
    let result = time::timeout(Duration::from_secs(30), async {
        let mut conn = pool.acquire().await?;
        get_demand_symbols(&mut conn).await
    })
    .await;
    match result {
        Ok(Ok(next)) if next != *current => {
            *current = next;
            return true;
        }
        Ok(Ok(_)) => {}
        Ok(Err(e)) => warn!("Keeping previous finance subscriptions: {e:#}"),
        Err(_) => warn!("Finance demand query timed out; keeping previous subscriptions"),
    }
    false
}

pub(crate) async fn run(mut state: FinanceState, publish: watch::Sender<Vec<String>>) {
    loop {
        time::sleep(REFRESH_INTERVAL).await;
        if !refresh(&state.pool, &mut state.subscriptions).await {
            continue;
        }
        let mut added = state.clone();
        {
            let previous = publish.borrow();
            added.subscriptions.retain(|s| !previous.contains(s));
        }
        if !added.subscriptions.is_empty() {
            initialize_symbols(added).await;
        }
        if publish.send(state.subscriptions.clone()).is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn failed_read_keeps_last_good_set() {
        let pool = PgPool::connect_lazy("postgres://localhost/unused").unwrap();
        pool.close().await;
        let mut current = vec!["AAPL".to_owned(), "KO".to_owned()];
        assert!(!refresh(&pool, &mut current).await);
        assert_eq!(current, ["AAPL", "KO"]);
    }
}
